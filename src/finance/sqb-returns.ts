import type { Prisma } from '@prisma/client';
import type { Row } from './sqb-follow';
import type { Receipt } from './sqb-match';

export type Flow = {
  day: string;
  key: string;
  time: string;
  refs: string[];
  cents: number;
};
type Link = Pick<Flow, 'key' | 'day' | 'time' | 'cents'> & { ref: string };
export type RefundTrace = {
  payment: Link;
  refunds: Link[];
  returned: number;
  net: number;
  block?: string;
  evidence: string;
};
const link = (x: Flow): Link => ({
  key: x.key,
  day: x.day,
  time: x.time,
  cents: x.cents,
  ref: x.refs[0],
});
const originalRef = (s: string) => /^(\d{10,})-\d+$/.exec(s)?.[1];
const shared = (a: Flow, b: Pick<Flow, 'refs'>) =>
  b.refs.some((x) => a.refs.includes(x));
// An amount or a time window is never a refund identifier. Even a unique channel
// match alone only freezes the receipt for inspection.
export function refundIndex(lines: Flow[]) {
  const payments = new Map<string, Set<Flow>>();
  const groups = new Map<Flow, { refunds: Flow[]; block?: string }>();
  const index = new Map<string, RefundTrace>();
  for (const p of lines)
    if (p.cents > 0)
      for (const ref of p.refs) {
        if (!ref) continue;
        if (!payments.has(ref)) payments.set(ref, new Set());
        payments.get(ref).add(p);
      }
  for (const f of lines) {
    if (f.cents >= 0) continue;
    const root = originalRef(f.refs[0]);
    const candidates = new Set(
      [...f.refs, root].flatMap((k) => [...(payments.get(k) || [])]),
    );
    for (const p of candidates) {
      const group = groups.get(p) || { refunds: [] };
      const exact = root === p.refs[0] || f.refs.includes(p.refs[0]);
      const corroborated = p.refs
        .slice(1)
        .some((r) => r.length >= 8 && r !== p.refs[0] && f.refs.includes(r));
      if (candidates.size !== 1)
        group.block = '退款关联多笔收款，请核实原流水号';
      else if (!exact || !corroborated || (root && root !== p.refs[0]))
        group.block = '退款仅有单项编号匹配或编号冲突，请核实原流水和通道凭证';
      else if (f.time < p.time) group.block = '退款时间早于原收款，请复核';
      if (group.refunds.some((v) => v.key === f.key || v.refs[0] === f.refs[0]))
        group.block = '退款流水号重复，请复核';
      group.refunds.push(f);
      groups.set(p, group);
    }
  }
  for (const [p, g] of groups) {
    const refunds = g.refunds
      .map(link)
      .sort(
        (a, b) => a.time.localeCompare(b.time) || a.key.localeCompare(b.key),
      );
    const returned = refunds.reduce((n, r) => n - r.cents, 0);
    const block =
      g.block || (returned > p.cents ? '累计退款超过实收，请复核' : undefined);
    const trace: RefundTrace = {
      payment: link(p),
      refunds,
      returned,
      net: p.cents - returned,
      block,
      evidence: block ? '退款关联待核实' : '原收款流水号和另一交易编号均一致',
    };
    index.set(p.key, trace);
    for (const f of refunds) index.set(f.key, trace);
  }
  return index;
}
type Db = Prisma.TransactionClient;
const columns = { key: true, day: true, time: true, cents: true, refs: true };
// Scope lives for one request or transaction, never reused on a later confirmation.
export class RefundScope {
  private pending?: Promise<Map<string, RefundTrace>>;
  private signals = new Map<string, Promise<Receipt[]>>();
  private flows = new Map<string, Flow>();
  private reviews = new Set<string>();
  constructor(
    private db: Db,
    private receipts?: (day: string) => Promise<Receipt[]>,
  ) {}
  private async load() {
    const negative = await this.db.sqbStatementLine.findMany({
      where: { cents: { lt: 0 } },
      select: columns,
    });
    const returns = negative.filter((r) => r.cents < 0);
    if (!returns.length) return new Map<string, RefundTrace>();
    const refs = new Set(
      returns
        .flatMap((f) => [...(f.refs as string[]), originalRef(f.refs[0])])
        .filter(Boolean),
    );
    // Include shared aliases as well as the embedded primary number, even when
    // the original payment was imported before the current statement format.
    for (const f of returns) this.flows.set(f.key, f as Flow);
    // Bound the working set on long-running ledgers. Aliases are JSON values and
    // may occur in any position, so a hash of the primary reference alone is unsafe.
    let last: string | undefined;
    for (;;) {
      const page = await this.db.sqbStatementLine.findMany({
        where: { cents: { gt: 0 }, ...(last ? { key: { gt: last } } : {}) },
        select: columns,
        orderBy: { key: 'asc' },
        take: 2000,
      });
      for (const p of page)
        if (p.cents > 0 && (p.refs as string[]).some((x) => refs.has(x)))
          this.flows.set(p.key, p as Flow);
      if (page.length < 2000) break;
      last = page[page.length - 1].key;
    }
    const index = refundIndex([...this.flows.values()]);
    if (index.size) {
      const reviews = await this.db.sqbReview.findMany({
        where: { lineKey: { in: [...index.keys()] } },
        select: { lineKey: true, reason: true },
      });
      this.reviews = new Set(
        reviews
          .filter((r) => r.reason !== '资金池核销 · 收钱吧流水')
          .map((r) => r.lineKey),
      );
    }
    return index;
  }
  async index() {
    return (this.pending ??= this.load());
  }
  receiptsFor(day: string) {
    if (!this.signals.has(day))
      this.signals.set(day, this.receipts?.(day) ?? Promise.resolve([]));
    return this.signals.get(day);
  }
  async resolve(key: string) {
    const trace = (await this.index()).get(key);
    if (!trace || trace.block) return trace;
    for (const f of [trace.payment, ...trace.refunds]) {
      if (this.reviews.has(f.key))
        return { ...trace, block: '原款或退款已有其他核验，保留原核验并复核' };
      if (!this.receipts) continue;
      const receipts = await this.receiptsFor(f.day);
      const flow = this.flows.get(f.key);
      if (
        receipts.some(
          (r) =>
            Math.sign(r.cents) === Math.sign(f.cents) &&
            (shared(flow, r) ||
              (r.time.startsWith(f.day) && f.cents < 0 && r.cents === f.cents)),
        )
      )
        return {
          ...trace,
          block: '存在系统收款或退款匹配，请核对两侧，避免重复扣减',
        };
    }
    return trace;
  }
  async project(rows: Row[]) {
    if (!rows.some((r) => r.bill)) return rows;
    await this.index();
    for (const r of rows) {
      if (!r.bill) continue;
      const trace = await this.resolve(r.bill.key);
      if (!trace) continue;
      r.refundTrace = trace;
      if (
        r.receipt ||
        (r.decision && r.decision.reason !== '资金池核销 · 收钱吧流水')
      )
        continue;
      if (!trace.block)
        r.refundEffect = r.bill.cents > 0 ? trace.returned : r.bill.cents;
      r.candidates = undefined;
      r.candidateCount = 0;
      r.status = r.bill.cents === r.refundEffect ? 'grouped' : 'changed';
      if (!trace.block) r.groupKind = 'refund';
    }
    return rows;
  }
}

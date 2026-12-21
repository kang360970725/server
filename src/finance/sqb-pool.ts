import { RefundScope, type RefundTrace } from './sqb-returns';
import { exchangeSources } from './sqb-exchange-source';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { isStored, storedFields } from './payment-source';
import { manualChannels } from './sqb-duplicate-payment';
import { delta, identity, type Row } from './sqb-follow';
import { reviewIds } from './sqb-combine';
import { shanghaiReceiptDay } from './receipt-reconciliation';

type Db = Prisma.TransactionClient;
type Read = (day: string, tx: Db) => Promise<Row[]>;
const hash = (v: unknown) =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex');
const key = (s: string) => s?.replace(/^INITIAL:(\d+)$/, 'ORDER:$1');
const prefix = '资金池核销 · ';
const original = '资金池原单 · ';
const issued = 'pool_apply',
  reversed = 'pool_undo';
const actions = [issued, reversed];
const conflict = (s = '资金状态已变化，请刷新后重新试算'): never => {
  throw new ConflictException(s);
};
const money = (v: unknown) => Math.round(Number(v) * 100);
const selection = {
  ...storedFields,
  id: true,
  autoSerial: true,
  status: true,
  isPaid: true,
  isTestPayment: true,
  isGifted: true,
  paidAmount: true,
  paymentTime: true,
  customerGameId: true,
  customerUserId: true,
  latestPayment: {
    select: { status: true, isTestPayment: true, channel: true },
  },
  refunds: {
    where: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } },
    select: {
      id: true,
      status: true,
      channel: true,
      externalRefundId: true,
      amount: true,
      refundType: true,
      raw: true,
      reason: true,
      updatedAt: true,
    },
  },
} satisfies Prisma.OrderSelect;
type Order = Prisma.OrderGetPayload<{ select: typeof selection }>;
function paid(o: Order) {
  return (
    !!o &&
    o.isPaid &&
    !o.isGifted &&
    !o.isTestPayment &&
    !isStored(o) &&
    !!o.paymentTime &&
    (!o.latestPayment ||
      (o.latestPayment.status === 'SUCCESS' &&
        !o.latestPayment.isTestPayment &&
        manualChannels.has(o.latestPayment.channel)))
  );
}
function validTarget(o: Order) {
  return (
    paid(o) &&
    !['CANCELLED', 'DRAFT', 'WAIT_PAYMENT', 'REFUNDED'].includes(o.status) &&
    !o.refunds.length
  );
}
function originalMode(o: Order) {
  if (!paid(o)) return;
  if (o.status === 'ARCHIVED' && !o.refunds.length) return '存单';
  const f = o.refunds[0];
  if (
    o.status === 'REFUNDED' &&
    o.refunds.length === 1 &&
    f.status === 'MANUAL_REQUIRED' &&
    (manualChannels.has(f.channel) || f.channel === 'MANUAL_OFFLINE') &&
    !(f.raw as { manualOfflineRefundCompleted?: boolean })
      ?.manualOfflineRefundCompleted &&
    f.refundType === 'FULL' &&
    !f.externalRefundId &&
    !/已.{0,4}(退款|退回|转账)/.test(f.reason || '') &&
    money(f.amount) === money(o.paidAmount)
  )
    return '换单';
}
async function eligibleRefunds(tx: Db, day: string, orders: Order[]) {
  const ids = orders
    .filter((o) => originalMode(o) === '换单')
    .map((o) => 'REFUND:' + o.refunds[0].id);
  const valid = ids.length ? await exchangeSources(tx, day, ids) : [];
  return new Set(valid.filter((v) => !v.block).map((v) => v.refund.orderId));
}
function same(a: Order, b: Order) {
  const game = (v: string) =>
    /^\d{5,32}$/.test(v?.trim()) && !/^0+$/.test(v.trim()) ? v.trim() : null;
  const x = game(a.customerGameId),
    y = game(b.customerGameId);
  if (x && y && x !== y) return;
  if (a.customerUserId && b.customerUserId)
    return a.customerUserId === b.customerUserId ? '会员一致' : undefined;
  return x && x === y ? '准确游戏 ID 一致' : undefined;
}
type Entry = {
  day: string;
  sourceDay: string;
  lineKey: string;
  ref: string;
  billTime: string;
  face: number;
  receiptId: string;
  targetTime: string;
  orderId: number;
  serial: string;
  due: number;
  cents: number;
  sourceId?: number;
  sourceSerial?: string;
  sourceReceipt?: string;
  sourceState?: string;
  basis: string;
  refundState?: string;
  fingerprint: string;
};
const fingerprint = (o: Order) =>
  hash([
    o.id,
    o.autoSerial,
    o.customerUserId,
    o.customerGameId,
    o.paymentTime,
    o.latestPayment?.channel,
    o.refunds.map((f) => [f.id, f.updatedAt]),
  ]);
export type PoolInput = {
  day: string;
  sourceDay: string;
  lineKey: string;
  receiptId: string;
  sourceId?: number;
  cents: number;
  token?: string;
  confirmed?: boolean;
  note?: string;
  reference?: string;
  noPayout?: boolean;
};
async function journal(tx: Db, days: string[]) {
  const events = await tx.sqbFollowUp.findMany({
    where: {
      action: { in: actions },
      OR: [{ day: { in: days } }, { paidDay: { in: days } }],
    },
    orderBy: [{ createdAt: 'desc' }, { caseId: 'asc' }],
  });
  const voided = new Map(
    events.filter((e) => e.action === reversed).map((e) => [e.caseId, e]),
  );
  return events
    .filter((e) => e.action === issued)
    .map((e) => {
      const v = voided.get(e.caseId);
      return {
        id: e.caseId,
        at: e.createdAt,
        operator: e.operatorId,
        note: e.note,
        voided: v
          ? { at: v.createdAt, operator: v.operatorId, note: v.note }
          : null,
        ...(e.snapshot as unknown as Entry),
      };
    });
}
type Event = Awaited<ReturnType<typeof journal>>[number];

export async function checkPoolSource(tx: Db, orderId: number) {
  const history = await tx.sqbFollowUp.findMany({
    where: { reference: 'POOL:' + orderId, action: { in: actions } },
    select: { caseId: true, action: true },
  });
  if (
    history.some(
      (e) =>
        e.action === issued &&
        !history.some((v) => v.action === reversed && v.caseId === e.caseId),
    )
  )
    conflict('该原单资金已转给其他订单，请先在收款资金池撤销抵用');
}

// Each application has a version-1 journal entry. A reversal appends version 2.
// The existing review uniqueness constraints reserve each face exactly once.
async function validateEvents(
  tx: Db,
  events: Event[],
  scope = new RefundScope(tx),
) {
  const active = events.filter((e) => !e.voided);
  const bad = new Set<string>();
  if (!active.length) return bad;
  const ids = [
    ...new Set(active.flatMap((e) => [e.orderId, e.sourceId].filter(Boolean))),
  ];
  const [orders, lines, receipts] = await Promise.all([
    tx.order.findMany({ where: { id: { in: ids } }, select: selection }),
    tx.sqbStatementLine.findMany({
      where: { key: { in: active.map((e) => e.lineKey) } },
    }),
    tx.orderReceipt.findMany({
      where: { orderId: { in: ids } },
      select: { receiptKey: true, amount: true, paidAt: true, orderId: true },
    }),
  ]);
  const index = new Map(orders.map((o) => [o.id, o]));
  const eligible = new Map<string, Set<number>>();
  for (const day of new Set(
    active.filter((e) => e.sourceId).map((e) => e.day),
  )) {
    eligible.set(day, await eligibleRefunds(tx, day, orders));
  }
  for (const e of active) {
    const o = index.get(e.orderId),
      from = index.get(e.sourceId);
    const line = lines.find((l) => l.key === e.lineKey);
    const trace = await scope.resolve(e.lineKey);

    const snapshot = receipts.find(
      (r) => r.orderId === e.orderId && key(r.receiptKey) === e.receiptId,
    );
    const amount =
      snapshot?.amount ??
      (e.receiptId === 'ORDER:' + o?.id ? o?.paidAmount : undefined);
    const at = snapshot?.paidAt ?? o?.paymentTime;
    if (
      (!validTarget(o) &&
        !(
          originalMode(o) &&
          !e.sourceId &&
          e.due === e.face &&
          e.cents === e.face
        )) ||
      fingerprint(o) !== e.fingerprint ||
      money(amount) !== e.due ||
      !at ||
      Math.floor(+at / 1000) !==
        Date.parse(e.targetTime.replace(' ', 'T') + '+08:00') / 1000 ||
      !line ||
      line.day !== e.sourceDay ||
      line.time !== e.billTime ||
      line.cents !== e.face ||
      line.refs[0] !== e.ref ||
      !!trace?.block ||
      (trace ? hash(trace) : undefined) !== e.refundState ||
      (trace && (e.sourceId || e.cents > trace.net)) ||
      (e.sourceId &&
        (!originalMode(from) ||
          (originalMode(from) === '换单' &&
            !eligible.get(e.day)?.has(from.id)) ||
          !same(from, o) ||
          money(from.paidAmount) !== e.face ||
          fingerprint(from) !== e.sourceState))
    )
      bad.add(e.id);
  }
  return bad;
}

export async function applyPool(
  tx: Db,
  day: string,
  rows: Row[],
  scope = new RefundScope(tx),
) {
  await scope.project(rows);
  if (!rows.some((r) => r.decision?.reason.startsWith('资金池'))) return rows;
  const entries = (await journal(tx, [day])).filter((e) => !e.voided);
  const invalid = await validateEvents(tx, entries, scope);
  for (const r of rows) {
    if (!r.decision?.reason.startsWith('资金池')) continue;
    const old = r.decision.reason.startsWith(original);
    const current = entries.filter((e) =>
      old
        ? e.sourceId === r.receipt?.orderId && e.lineKey === r.bill?.key
        : r.bill
          ? !e.sourceId && e.lineKey === r.bill.key
          : e.receiptId === key(r.receipt?.id),
    );
    const valid = current.filter((e) => !invalid.has(e.id));
    const used = valid.reduce((n, e) => n + e.cents, 0);
    r.poolStale = valid.length !== current.length;
    if (
      !current.length ||
      !valid.length ||
      (old && r.poolStale) ||
      used > (r.bill?.cents || r.receipt?.cents || 0) - (r.refundEffect || 0) ||
      (old && r.receipt?.cents !== r.bill?.cents)
    ) {
      r.status = 'changed';
      r.poolStale = true;
      continue;
    }
    if (old) {
      r.status = 'reviewed';
      continue;
    }
    r.poolUsed = used;
    if (!r.bill)
      r.poolInherited = valid
        .filter((e) => e.sourceId)
        .reduce((n, e) => n + e.cents, 0);
    r.status = delta(r) === 0 && !r.poolStale ? 'grouped' : 'changed';
    r.groupKind = 'pool';
  }
  return rows;
}
export function poolSummary(rows: Row[]) {
  const breakdown = new Map<
    string,
    { label: string; count: number; cents: number }
  >();
  const refunds: RefundTrace[] = [];
  let refundEffect = 0,
    refundWarnings = 0;
  let cash = 0,
    system = 0,
    more = 0,
    less = 0,
    unresolved = 0,
    trial = 0,
    contested = 0,
    trialCount = 0,
    contestedCount = 0,
    inherited = 0,
    stale = 0;
  let cross = 0,
    legacy = 0,
    allocated = 0;
  for (const r of rows) {
    const b = r.bill?.cents || 0,
      s = r.receipt?.cents || 0;
    cash += b;
    system += s;
    if (r.refundTrace) {
      if (!refunds.some((t) => t.payment.key === r.refundTrace.payment.key)) {
        refunds.push(r.refundTrace);
        if (r.refundTrace.block) refundWarnings++;
      }
      refundEffect += r.refundEffect || 0;
    }
    if (r.status === 'offset') {
      trial += b;
      trialCount++;
      continue;
    }
    if (r.status === 'ambiguous') {
      contested += b;
      contestedCount++;
      continue;
    }
    if (
      r.poolStale ||
      r.exchangeStale ||
      (r.status === 'changed' && !r.poolUsed && !r.refundTrace)
    )
      stale++;
    if (r.refundEffect && !delta(r) && !r.poolUsed && !r.poolStale) continue;
    if (r.poolUsed) {
      inherited += r.poolInherited || 0;
      cross += b ? r.poolUsed : -r.poolUsed;
      if (b) allocated += r.poolUsed;
    } else if (
      ['reviewed', 'grouped', 'matched', 'recovered'].includes(r.status)
    ) {
      legacy += b - s;
      if (b > 0) allocated += b;
      continue;
    }
    const d = delta(r);
    if (d) {
      const label = r.refundTrace?.block
        ? '退款关联待核实'
        : r.refundEffect
          ? '部分退款后待分配'
          : r.poolStale
            ? '核销需复核'
            : r.poolUsed
              ? '部分核销余款'
              : b && s
                ? '金额不符'
                : b > 0
                  ? '未认领收款'
                  : b < 0
                    ? '未关联退款'
                    : s < 0
                      ? '系统退款待核实'
                      : r.receipt?.kind === 'SUPPLEMENT'
                        ? '补收待核实'
                        : r.receipt?.kind === 'RECHARGE'
                          ? '充值待核实'
                          : '订单收款待核实';
      const id = label + Math.sign(d);
      const part = breakdown.get(id) || { label, count: 0, cents: 0 };
      part.count++;
      part.cents += d;
      breakdown.set(id, part);
    }
    if (d > 0) more += d;
    if (d < 0) less -= d;
    if (d || r.poolStale) unresolved++;
  }
  return {
    cash,
    system,
    raw: cash - system,
    breakdown: [...breakdown.values()].sort(
      (a, b) => Math.abs(b.cents) - Math.abs(a.cents),
    ),
    inherited,
    poolEffect: cross,
    refunds,
    refundEffect,
    refundWarnings,
    explained: legacy + cross + refundEffect,
    remaining: more - less,
    more,
    less,
    unresolved,
    allocated,
    trial,
    trialCount,
    contested,
    contestedCount,
    stale,
    clear:
      !refundWarnings &&
      !stale &&
      !unresolved &&
      !trialCount &&
      !contestedCount,
  };
}

const free = (r: Row) =>
  !r.poolStale &&
  !r.refundTrace?.block &&
  (r.poolUsed > 0 ||
    (r.refundEffect > 0 && !r.decision && r.refundTrace.net > 0) ||
    (!r.decision &&
      ['billOnly', 'systemOnly', 'candidate', 'offset', 'ambiguous'].includes(
        r.status,
      ) &&
      r.evidence !== 'reference'));
type Notice = {
  level: 'stop' | 'review' | 'candidate' | 'info';
  message: string;
};
function notices(fields: Notice[]) {
  const unique = [...new Map(fields.map((n) => [n.message, n])).values()];
  // Retain the flat field for clients deployed before tiered notices.
  return { notices: unique, warnings: unique.map((n) => n.message) };
}
function cashWarnings(
  sources: Row[],
  targets: Row[],
  r: Row,
  live: Event[],
  denied = false,
) {
  const b = r.bill;
  if (!b) return notices([]);
  const fields: Notice[] = [];
  const add = (level: Notice['level'], message: string) =>
    fields.push({ level, message });
  if (denied && !r.refundTrace?.block)
    add('stop', '涉及退款、补收登记或凭证不完整，暂停分配');
  if (r.refundTrace?.block) add('stop', r.refundTrace.block);
  if (r.poolStale) add('stop', '退款或订单变化，原核销需复核');
  if (r.status === 'ambiguous')
    add('review', '多笔同额争用，请逐笔核实付款凭证');
  if (r.status === 'candidate' && r.candidates?.some((c) => c.shared))
    add('review', '同一订单还有其他流水候选，请核对付款凭证');
  if (r.receipt) add('info', '已有配对 ' + r.receipt.serial);
  const rows = [...new Set([...sources, ...targets])];
  const available = b.cents - (r.refundEffect || 0) - (r.poolUsed || 0);
  const competing = sources.filter(
    (x) =>
      x !== r &&
      x.bill?.cents > 0 &&
      free(x) &&
      x.bill.cents - (x.refundEffect || 0) - (x.poolUsed || 0) === available,
  );
  if (available > 0 && free(r) && competing.length)
    add(
      'candidate',
      '另有同额可用流水，尾号 ' +
        competing.map((x) => x.bill.refs[0].slice(-6)).join('、') +
        '，请核对付款人',
    );
  const candidates = new Set(
    rows
      .filter(
        (x) =>
          x.receipt &&
          ['offset', 'ambiguous', 'systemOnly'].includes(x.status) &&
          x.receipt.cents === available,
      )
      .map((x) => x.receipt.serial),
  );
  for (const c of r.candidates || []) candidates.add(c.serial);
  if (available > 0 && free(r) && candidates.size > 1)
    add(
      'candidate',
      '同额候选 ' + [...candidates].join('、') + '，不可重复分配',
    );
  for (const e of live)
    if (e.lineKey === b.key)
      add(
        available > 0 ? 'review' : 'info',
        '已分配 ' + e.serial + ' ¥' + (e.cents / 100).toFixed(2),
      );
  return notices(fields);
}
export async function poolBook(
  tx: Db,
  read: Read,
  day: string,
  sourceDay: string,
) {
  const targets = await read(day, tx);
  const sources = day === sourceDay ? targets : await read(sourceDay, tx);
  if (!targets.length || !sources.length)
    return conflict('请先保存目标日期和原收款日的账单');
  const days = [...new Set([day, sourceDay])];
  const entries = await journal(tx, days);
  const live = entries.filter((e) => !e.voided);
  const ids = [
    ...new Set(
      [...targets, ...sources]
        .map((r) => r.receipt?.orderId)
        .concat(live.map((e) => e.orderId))
        .filter(Boolean),
    ),
  ];
  const [orders, reports, negative, legacy] = await Promise.all([
    tx.order.findMany({ where: { id: { in: ids } }, select: selection }),
    tx.sqbFollowUp.findMany({
      where: {
        action: 'reported',
        OR: [{ paidDay: { in: days } }, { day: { in: days } }],
      },
      select: { caseId: true, reference: true, paidDay: true },
    }),
    tx.sqbStatementLine.findMany({
      where: { day: { gte: sourceDay }, cents: { lt: 0 } },
      select: { refs: true, cents: true, day: true },
    }),
    tx.sqbFollowUp.findMany({
      where: { action: 'bundle', caseId: { startsWith: 'bundle:exchange:' } },
      select: { caseId: true },
    }),
  ]);
  const index = new Map(orders.map((o) => [o.id, o]));
  const revoked = new Set(negative.flatMap((r) => r.refs as string[]));
  const pending = new Set(reports.map((e) => e.caseId));
  const reservedRefs = new Set(
    targets
      .filter((r) => r.evidence === 'reference')
      .flatMap((r) => r.bill?.refs || []),
  );
  const items = targets.flatMap((r) => {
    const t = r.receipt,
      o = index.get(t?.orderId);
    if (
      !t?.orderId ||
      !['INITIAL', 'SUPPLEMENT'].includes(t.kind) ||
      t.cents <= 0 ||
      !validTarget(o) ||
      t.refs.some((ref) => reservedRefs.has(ref)) ||
      !free(r) ||
      pending.has(identity(day, r)) ||
      r.poolUsed >= t.cents
    )
      return [];
    return [
      {
        id: key(t.id),
        orderId: o.id,
        serial: t.serial,
        kind: t.kind,
        time: t.time,
        staff: t.staff,
        due: t.cents,
        remaining: t.cents - (r.poolUsed || 0),
        suggested: r.bill?.key,
        trial: r.status === 'offset' || r.status === 'ambiguous',
      },
    ];
  });
  const funds = sources.flatMap((r) => {
    const b = r.bill;
    if (!b || b.cents <= 0) return [];
    const denied =
      !b.refs[0] ||
      b.refs.some(
        (ref) =>
          (revoked.has(ref) && !r.refundEffect) ||
          reports.some((p) => p.paidDay === sourceDay && p.reference === ref),
      );
    const net = b.cents - (r.refundEffect || 0);
    const used =
      r.poolUsed ||
      (free(r)
        ? 0
        : ['matched', 'reviewed', 'grouped', 'recovered'].includes(r.status)
          ? net
          : 0);
    const blocked =
      denied ||
      !free(r) ||
      (r.receipt?.orderId &&
        ['ARCHIVED', 'REFUNDED'].includes(
          index.get(r.receipt.orderId)?.status,
        )) ||
      r.receipt?.kind === 'RECHARGE' ||
      r.receipt?.kind === 'BALANCE_NOTE' ||
      r.receipt?.kind === 'OTHER_INCOME';
    return [
      {
        lineKey: b.key,
        ref: b.refs[0],
        time: b.time,
        face: b.cents,
        used,
        remaining: blocked ? 0 : Math.max(0, net - used),
        trace: r.refundTrace,
        net,
        ...cashWarnings(sources, targets, r, live, denied),
        blocked,
        status: r.status,
        paired: r.receipt?.serial,
        stale: r.poolStale,
      },
    ];
  });
  const validRefunds = await eligibleRefunds(tx, day, orders);
  const originals = sources.flatMap((r) => {
    const t = r.receipt,
      o = index.get(t?.orderId);
    const mode = originalMode(o);
    if (
      !mode ||
      r.refundTrace ||
      (mode === '换单' && !validRefunds.has(o.id)) ||
      t.kind !== 'INITIAL' ||
      t.cents !== money(o.paidAmount) ||
      r.poolStale ||
      pending.has(identity(sourceDay, r))
    )
      return [];
    const parent = live.find(
      (e) =>
        e.receiptId === key(t.id) &&
        e.cents === t.cents &&
        e.face === t.cents &&
        !e.sourceId &&
        e.sourceDay === sourceDay,
    );
    const b = parent
      ? sources.find((x) => x.bill?.key === parent.lineKey && !x.poolStale)
          ?.bill
      : r.bill;
    const used = live
      .filter((e) => e.sourceId === o.id)
      .reduce((s, e) => s + e.cents, 0);
    if (
      !b ||
      b.cents !== t.cents ||
      (!parent &&
        !['offset', 'ambiguous', 'reviewed', 'matched'].includes(r.status)) ||
      b.refs.some(
        (ref) =>
          revoked.has(ref) ||
          reports.some((p) => p.paidDay === sourceDay && p.reference === ref),
      ) ||
      !b.refs[0] ||
      used >= b.cents ||
      sourceDay > day ||
      legacy.some(
        (e) => e.caseId === 'bundle:exchange:REFUND:' + o.refunds[0]?.id,
      ) ||
      negative.some(
        (n) =>
          n.cents === -t.cents &&
          [
            day,
            sourceDay,
            shanghaiReceiptDay(o.refunds[0]?.updatedAt || o.paymentTime),
          ].includes(n.day),
      )
    )
      return [];
    if (sources.some((x) => x.bill?.key === b.key && x.refundTrace)) return [];
    const eligible = items
      .filter((i) => i.orderId !== o.id && same(o, index.get(i.orderId)))
      .map((i) => i.id);
    return [
      {
        lineKey: b.key,
        ref: b.refs[0],
        time: b.time,
        face: b.cents,
        used,
        remaining: b.cents - used,
        sourceId: o.id,
        serial: o.autoSerial,
        receiptId: t.id,
        mode,
        ...cashWarnings(sources, targets, r, live),
        eligible,
        status: r.status,
      },
    ];
  });
  const staleIds = await validateEvents(tx, live);
  const history = entries.map((e) => ({
    id: e.id,
    day: e.day,
    sourceDay: e.sourceDay,
    ref: e.ref,
    serial: e.serial,
    orderId: e.orderId,
    sourceId: e.sourceId,
    sourceSerial: e.sourceSerial,
    lineKey: e.lineKey,
    receiptId: e.receiptId,
    cents: e.cents,
    basis: e.basis,
    operator: e.operator,
    at: e.at,
    note: e.note,
    voided: e.voided,
    stale:
      staleIds.has(e.id) ||
      sources.some((r) => r.bill?.key === e.lineKey && r.poolStale) ||
      targets.some(
        (r) => r.receipt && key(r.receipt.id) === e.receiptId && r.poolStale,
      ),
  }));
  return {
    data: {
      day,
      sourceDay,
      items,
      funds,
      originals,
      history,
      summary: poolSummary(targets),
    },
    index,
    targets,
    sources,
    live,
  };
}

type Book = Awaited<ReturnType<typeof poolBook>>;
export async function poolPlan(tx: Db, read: Read, input: PoolInput) {
  return planPart(await poolBook(tx, read, input.day, input.sourceDay), input);
}
function planPart(book: Book, input: PoolInput) {
  const { day, sourceDay, lineKey, receiptId, sourceId, cents } = input;
  if (
    !Number.isSafeInteger(cents) ||
    cents <= 0 ||
    typeof lineKey !== 'string' ||
    typeof receiptId !== 'string' ||
    (sourceId !== undefined &&
      (!Number.isSafeInteger(sourceId) || sourceId <= 0))
  )
    throw new BadRequestException('请选择流水、目标收款和正数金额');
  const { data, index, targets, sources, live } = book;
  const t = data.items.find((i) => i.id === receiptId);
  const old =
    sourceId &&
    data.originals.find(
      (i) => i.lineKey === lineKey && i.sourceId === sourceId,
    );
  const f = sourceId ? old : data.funds.find((i) => i.lineKey === lineKey);
  if (
    !t ||
    !f ||
    cents > Math.min(f.remaining, t.remaining) ||
    (old && !old.eligible.includes(t.id))
  )
    return conflict('流水或订单不可用、金额超限或客户身份不一致');
  const order = index.get(t.orderId);
  const peer = live.filter((e) => e.lineKey === lineKey && !e.sourceId);
  if (
    !old &&
    peer.some(
      (e) =>
        e.orderId !== order.id &&
        (!index.has(e.orderId) || !same(order, index.get(e.orderId))),
    )
  )
    return conflict('同一流水仅可分给同一客户的订单');
  const basis = old
    ? old.mode + '抵用 · ' + same(order, index.get(sourceId))
    : day !== sourceDay
      ? '跨日收款'
      : peer.length
        ? '合并付款'
        : t.remaining < t.due
          ? '分笔付款'
          : '按凭证核销';
  const target = targets.find((r) => key(r.receipt?.id) === receiptId);
  const source = sources.find((r) => r.bill?.key === lineKey);
  const entry: Entry = {
    day,
    sourceDay,
    lineKey,
    ref: f.ref,
    billTime: f.time,
    face: f.face,
    receiptId,
    orderId: t.orderId,
    serial: t.serial,
    due: t.due,
    targetTime: t.time,
    cents,
    basis,
    ...(source.refundTrace ? { refundState: hash(source.refundTrace) } : {}),
    fingerprint: fingerprint(order),
    ...(old
      ? {
          sourceId,
          sourceReceipt: old.receiptId,
          sourceSerial: old.serial,
          sourceState: fingerprint(index.get(sourceId)),
        }
      : {}),
  };
  const stamp = data.history
    .filter((e) => e.lineKey === lineKey || e.receiptId === receiptId)
    .map((e) => [e.id, !!e.voided]);
  const before = data.summary.remaining;
  const sourceBefore =
    day === sourceDay ? before : poolSummary(sources).remaining;
  const after = before + (old || day !== sourceDay ? cents : 0);
  const sourceAfter =
    day === sourceDay ? after : sourceBefore - (old ? 0 : cents);
  const preview = {
    before,
    after,
    sourceBefore,
    sourceAfter,
    sourceLeft: f.remaining - cents,
    targetLeft: t.remaining - cents,
    ...notices([
      ...f.notices,
      ...(t.suggested && t.suggested !== lineKey
        ? [
            {
              level: 'review' as const,
              message: '目标订单已试配另一笔收款，核实后才可改配',
            },
          ]
        : []),
      ...(!old && source.receipt && key(source.receipt.id) !== receiptId
        ? [
            {
              level: 'review' as const,
              message:
                '这笔收款已试配 ' +
                source.receipt.serial +
                '，请先核实改配依据',
            },
          ]
        : []),
    ]),
    basis,
    serial: t.serial,
    cents,
    token: hash([
      entry,
      before,
      sourceBefore,
      f.remaining,
      t.remaining,
      stamp,
      f.warnings,
      source.status,
      source.receipt?.id,
      target.status,
      target.bill?.key,
    ]),
  };
  return { preview, entry, target, source };
}
function reason(input: { confirmed?: boolean; note?: string }) {
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (input.confirmed !== true || !note || note.length > 120)
    throw new BadRequestException('请核实凭证并填写依据（最多 120 字）');
  return note;
}
export async function postPool(
  tx: Db,
  read: Read,
  input: PoolInput,
  operatorId: number,
) {
  const note = reason(input);
  const { preview, entry: e, target, source } = await poolPlan(tx, read, input);
  if (
    input.token !== preview.token ||
    typeof input.reference !== 'string' ||
    input.reference.trim() !== e.ref ||
    (e.sourceId && input.noPayout !== true)
  )
    return conflict('请核实完整流水号、未实际退回的凭证和最新试算结果');
  const reserve: Prisma.SqbReviewCreateManyInput[] = [];
  if (!target.decision) {
    if (
      await tx.sqbReview.findFirst({
        where: { receiptId: { in: reviewIds(target.receipt) } },
      })
    )
      return conflict();
    reserve.push({
      day: e.day,
      receiptId: e.receiptId,
      reason: prefix + '收款记录',
      operatorId,
    });
  }
  if (!source.decision) {
    reserve.push({
      day: e.sourceDay,
      lineKey: e.lineKey,
      receiptId: e.sourceReceipt || null,
      reason: e.sourceId ? original + '保留原流水' : prefix + '收钱吧流水',
      operatorId,
    });
  }
  if (reserve.length) await tx.sqbReview.createMany({ data: reserve });
  const caseId = 'pool:' + preview.token;
  await tx.sqbFollowUp.create({
    data: {
      caseId,
      day: e.day,
      paidDay: e.sourceDay,
      version: 1,
      action: issued,
      operatorId,
      note,
      reference: e.sourceId ? 'POOL:' + e.sourceId : null,
      snapshot: e,
    },
  });
  return { id: caseId, ...preview };
}

export type UndoPool = {
  day: string;
  id: string;
  confirmed: boolean;
  note: string;
};
export async function undoPool(tx: Db, input: UndoPool, operatorId: number) {
  const note = reason(input);
  const entries = await journal(tx, [input.day]);
  const e = entries.find((x) => x.id === input.id && !x.voided);
  if (!e) return conflict('核销记录不存在或已撤销');
  const rest = (await journal(tx, [e.day, e.sourceDay])).filter(
    (x) => !x.voided && x.id !== e.id,
  );
  if (rest.some((x) => x.sourceId === e.orderId))
    return conflict('请先撤销下游的存单或换单抵用');
  const record = await tx.sqbFollowUp.findUniqueOrThrow({
    where: { caseId_version: { caseId: e.id, version: 1 } },
  });
  await tx.sqbFollowUp.create({
    data: {
      caseId: e.id,
      version: 2,
      day: e.day,
      paidDay: e.sourceDay,
      action: reversed,
      note,
      operatorId,
      reference: record.reference,
      snapshot: record.snapshot as Prisma.InputJsonValue,
    },
  });
  if (!rest.some((x) => x.receiptId === e.receiptId))
    await tx.sqbReview.deleteMany({
      where: {
        day: e.day,
        receiptId: e.receiptId,
        lineKey: null,
        reason: prefix + '收款记录',
      },
    });
  if (!rest.some((x) => x.lineKey === e.lineKey))
    await tx.sqbReview.deleteMany({
      where: {
        day: e.sourceDay,
        lineKey: e.lineKey,
        reason: e.sourceId ? original + '保留原流水' : prefix + '收钱吧流水',
      },
    });
  return { id: e.id, voided: true };
}

// Preview only. There is deliberately no group confirmation token. Every
// persisted allocation is still revalidated against the latest ledger.
export type GroupInput = {
  day: string;
  sourceDay: string;
  parts: Pick<PoolInput, 'lineKey' | 'sourceId' | 'receiptId' | 'cents'>[];
};
export async function previewGroup(tx: Db, read: Read, body: GroupInput) {
  const { day, sourceDay, parts } = body;
  if (
    !Array.isArray(parts) ||
    parts.length < 2 ||
    parts.length > 30 ||
    parts.some((p) => !p || typeof p !== 'object')
  )
    throw new BadRequestException('请选择 2 至 30 条分配明细');
  const book = await poolBook(tx, read, day, sourceDay);
  const planned = parts.map((p) => planPart(book, { ...p, day, sourceDay }));
  const pairs = new Set<string>(),
    fields: Notice[] = [];
  const funds = new Map<
    string,
    {
      ref: string;
      remaining: number;
      used: number;
      sourceId?: number;
      serial?: string;
    }
  >();
  const items = new Map<
    string,
    { serial: string; receiptId: string; remaining: number; used: number }
  >();
  let total = 0,
    inherited = 0;
  for (const { preview, entry: e } of planned) {
    const id = JSON.stringify([e.lineKey, e.receiptId]);
    if (pairs.has(id)) return conflict('同一流水与订单收款重复，请合并为一行');
    pairs.add(id);
    const f = funds.get(e.lineKey) || {
      ref: e.ref,
      remaining: preview.sourceLeft + e.cents,
      used: 0,
      sourceId: e.sourceId,
      serial: e.sourceSerial,
    };
    const t = items.get(e.receiptId) || {
      serial: e.serial,
      receiptId: e.receiptId,
      remaining: preview.targetLeft + e.cents,
      used: 0,
    };
    if (
      f.sourceId !== e.sourceId ||
      planned.some(({ entry: x }) => x.sourceId === e.orderId)
    )
      return conflict('同一原款不可同时参与收款分配与换单抵用');
    if (
      planned.some(
        ({ entry: x }) =>
          x.lineKey === e.lineKey &&
          x.orderId !== e.orderId &&
          !same(book.index.get(x.orderId), book.index.get(e.orderId)),
      )
    )
      return conflict('同一流水的目标客户不一致，请拆开核实');
    f.remaining -= e.cents;
    t.remaining -= e.cents;
    if (f.remaining < 0 || t.remaining < 0)
      return conflict('累计分配超出可用净收款或订单待核销金额');
    f.used += e.cents;
    t.used += e.cents;
    items.set(e.receiptId, t);
    funds.set(e.lineKey, f);
    total += e.cents;
    if (e.sourceId) inherited += e.cents;
    fields.push(...preview.notices);
  }
  const { before, sourceBefore } = planned[0].preview;
  const after = before + (day === sourceDay ? inherited : total);
  return {
    day,
    sourceDay,
    before,
    after,
    sourceBefore,
    sourceAfter: day === sourceDay ? after : sourceBefore - (total - inherited),
    total,
    inherited,
    items: [...items.values()],
    funds: [...funds.values()],
    ...notices(fields),
    allocations: planned.map(({ entry: e }) => ({
      ref: e.ref,
      serial: e.serial,
      cents: e.cents,
      basis: e.basis,
    })),
  };
}

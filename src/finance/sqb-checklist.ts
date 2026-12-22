import { suggestBundles } from './sqb-bundles';
import type { Prisma } from '@prisma/client';
import type { analyse } from './sqb-analysis';
import { identity, openRows, delta, type Row } from './sqb-follow';
import { sameCustomer } from './sqb-exchange';
import type { ExchangeSource } from './sqb-exchange-source';
import { shanghaiReceiptDay } from './receipt-reconciliation';

export const checklistSelect = {
  id: true,
  customerGameId: true,
  customerOriginalIdentifier: true,
  customerUserId: true,
  openedAt: true,
  projectId: true,
  projectSnapshot: true,
  dispatches: {
    orderBy: { round: 'asc' },
    select: {
      assignedAt: true,
      archivedAt: true,
      completedAt: true,
      participants: { select: { userId: true } },
    },
  },
  refunds: {
    where: {
      status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] },
      channel: { not: 'SQB_DUPLICATE_VOID' },
    },
    orderBy: { createdAt: 'asc' },
    select: {
      amount: true,
      status: true,
      createdAt: true,
      refundType: true,
      externalRefundId: true,
    },
  },
} satisfies Prisma.OrderSelect;
type Meta = Prisma.OrderGetPayload<{ select: typeof checklistSelect }>;
// Direct completion sets both timestamps to the same instant. A stored
// round can subsequently be closed (for example, by a refund).
const wasArchived = (d: Meta['dispatches'][number]) =>
  !!d.archivedAt && (!d.completedAt || +d.archivedAt < +d.completedAt);
const clock = (s: string) => Date.parse(s.replace(' ', 'T') + '+08:00');
const local = (at: Date) =>
  new Date(+at + 28800000).toISOString().slice(0, 19).replace('T', ' ');
const yuan = (n: number) => '¥' + (n / 100).toFixed(2);
const name = (o: Meta) => (o?.projectSnapshot as { name?: string })?.name;
function compare(a: Meta, b: Meta) {
  if (!a || !b) return;
  return sameCustomer(
    {
      customerGameId: a.customerGameId,
      customerUserId: a.customerUserId,
      originalIdentifier: a.customerOriginalIdentifier,
    } as ExchangeSource,
    b,
  );
}
const team = (m: Meta) =>
  m?.dispatches?.[0]?.participants
    .map((p) => p.userId)
    .sort((a, b) => a - b)
    .join(',');
type Task = {
  bundle?: ReturnType<typeof suggestBundles>[number]['seed'];
  title: string;
  priority: number;
  difference: number;
  reason: string[];
  next: string;
  orders: {
    id: number;
    serial: string;
    project?: string;
    staff: string;
    time: string;
    channel: string;
    cents: number;
    role: string;
  }[];
  flows: { time: string; ref: string; cents: number; role: string }[];
  events: { time: string; label: string }[];
  cases: { key: string; label: string; caseId: string }[];
  cardId?: string;
};
type Analysis = ReturnType<typeof analyse>;

// A task owns only the open rows listed in cases. Timeline events and links
// can appear in multiple hypotheses and never contribute to the arithmetic.
export function buildChecklist(
  day: string,
  rows: Row[],
  metadata: Meta[],
  analysis: Analysis,
  days: string[],
  locked = new Set<string>(),
) {
  const meta = new Map(metadata.map((o) => [o.id, o]));
  const open = openRows(rows);
  const left = new Set(open.filter((r) => delta(r) !== 0));
  const tasks: Task[] = [];
  const order = (r: Row) => meta.get(r.receipt?.orderId);
  const anchor = (r: Row) =>
    +(order(r)?.dispatches?.[0]?.assignedAt || 0) || clock(r.receipt.time);
  const gap = (r: Row, b: Row) =>
    Math.min(
      Math.abs(clock(r.receipt.time) - clock(b.bill.time)),
      Math.abs(anchor(r) - clock(b.bill.time)),
    );
  const orders = () =>
    [...left].filter(
      (r) =>
        r.status === 'systemOnly' &&
        !r.decision &&
        r.receipt?.kind === 'INITIAL' &&
        r.receipt.cents > 0 &&
        r.receipt.orderId,
    );
  const bills = () =>
    [...left].filter(
      (r) =>
        r.status === 'billOnly' &&
        !r.decision &&
        !r.candidates?.length &&
        r.bill?.cents > 0,
    );
  const source = (r: Row) => r.receipt?.id || r.bill?.key;
  const add = (
    members: Row[],
    title: string,
    reason: string[],
    next: string,
    priority: number,
    cardId?: string,
    context: Row[] = [],
  ) => {
    const task: Task = {
      title,
      priority,
      reason,
      next,
      cardId,
      difference: members.reduce((n, r) => n + delta(r), 0),
      orders: [],
      flows: [],
      events: [],
      cases: members.map((r) => ({
        key: source(r),
        caseId: identity(day, r),
        label: r.receipt?.serial || '流水 ' + r.bill.refs[0],
      })),
    };
    members.forEach((r) => left.delete(r));
    const references = new Set<number>();
    const addRow = (r: Row, role: string) => {
      const t = r.refundTrace;
      if (t && r.bill?.cents > 0) {
        if (t.block) task.reason.push(t.block);
        else {
          role += ' · 退款后待分配';
          task.reason.push(
            '收钱吧原收 ' +
              yuan(t.payment.cents) +
              '，累计退 ' +
              yuan(t.returned) +
              '，净收 ' +
              yuan(t.net) +
              '。' +
              t.evidence +
              '。',
          );
          task.events.push({
            time: t.payment.time,
            label: '收钱吧原收 ' + yuan(t.payment.cents),
          });
          for (const f of t.refunds)
            task.events.push({
              time: f.time,
              label: '收钱吧退款 ' + yuan(-f.cents) + ' · ' + f.ref,
            });
        }
      }
      if (
        r.bill &&
        !task.flows.some(
          (x) => x.ref === r.bill.refs[0] && x.time === r.bill.time,
        )
      )
        task.flows.push({
          time: r.bill.time,
          ref: r.bill.refs[0],
          cents: r.bill.cents,
          role,
        });
      const receipt = r.receipt;
      if (!receipt) return;
      const { serial, staff, time, cents, orderId: id } = receipt;
      const m = meta.get(id);
      task.orders.push({
        id,
        serial,
        staff,
        time,
        cents,
        project: name(m),
        role,
        channel: receipt.channelLabel || '核对支付方式',
      });
      if (role === '历史退单')
        task.events.push({
          time,
          label:
            serial + ' 历史退单 ' + yuan(Math.abs(cents)) + ' · 核实退款去向',
        });
      else
        task.events.push({
          time,
          label:
            serial +
            ' ' +
            ({ SUPPLEMENT: '补收', REFUND: '退款入账', RECHARGE: '会员充值' }[
              receipt.kind
            ] || '系统收款') +
            ' ' +
            yuan(cents),
        });
      if (!m || references.has(id)) return;
      references.add(id);
      for (const d of m.dispatches || []) {
        if (d.assignedAt)
          task.events.push({
            time: local(d.assignedAt),
            label: serial + ' 派单',
          });
        if (wasArchived(d))
          task.events.push({
            time: local(d.archivedAt),
            label: serial + ' 存单',
          });
        if (d.completedAt)
          task.events.push({
            time: local(d.completedAt),
            label: serial + ' 完成',
          });
      }
      for (const f of m.refunds || [])
        if (f.createdAt)
          task.events.push({
            time: local(f.createdAt),
            label:
              serial +
              ' ' +
              (f.refundType === 'PARTIAL' ? '部分退单' : '全额退单') +
              ' ' +
              yuan(Math.round(Number(f.amount) * 100)) +
              ' · ' +
              (f.status === 'MANUAL_REQUIRED'
                ? '待确认线下退款'
                : '系统已登记退款'),
          });
    };
    members.forEach((r) => addRow(r, '本组'));
    for (const r of new Set(context))
      if (!members.includes(r)) addRow(r, '关联记录');
    const alternatives = analysis.cards.filter(
      (c) =>
        c.orders.some((o) => members.some((r) => r.receipt?.id === o.id)) ||
        c.bills.some((b) => members.some((r) => r.bill?.key === b.key)),
    );
    for (const c of alternatives) {
      if (c.kind === 'later') {
        for (const bill of c.relatedBills)
          addRow({ bill, status: '' }, '跨日同额');
        for (const receipt of c.related)
          addRow({ receipt, status: '' }, '跨日同额');
      }
      if (
        c.exchange &&
        !task.orders.some((o) => o.id === c.exchange.refund.orderId)
      ) {
        addRow(
          { status: '', receipt: c.exchange.refund, bill: c.exchange.payment },
          '历史退单',
        );
        reason.push(
          c.exchange.refund.serial +
            ' 有退款记录。' +
            (c.exchange.block || c.exchange.evidence),
        );
      }
    }
    if (alternatives.some((c) => c.kind === 'later'))
      reason.push('存在跨日线索，请核实付款人和原始流水号。');
    if (alternatives.some((c) => c.conflict))
      reason.push('另有候选争用同一记录，请排除同额错配。');
    for (const b of task.flows)
      if (!b.role.includes('退款后待分配'))
        task.events.push({
          time: b.time,
          label: '收钱吧 ' + yuan(b.cents) + ' · ' + b.ref + ' · ' + b.role,
        });
    task.events.sort((a, b) => a.time.localeCompare(b.time));
    tasks.push(task);
    return task;
  };

  for (const card of analysis.cards) {
    if (card.kind !== 'partial') continue;
    const order = rows.find((r) => r.receipt?.id === card.orders[0].id);
    const flow = rows.find((r) => r.bill?.key === card.bills[0].key);
    const members = [...new Set([order, flow])];
    if (members.some((r) => !r || !left.has(r) || locked.has(identity(day, r))))
      continue;
    add(
      members,
      '部分退款待确认，是否只收了 ' + yuan(card.bills[0].cents) + '？',
      [card.reason],
      card.next,
      0,
      card.id,
    );
  }

  // A void followed by re-dispatch may leave the initial and supplement
  // paired to real money while the replacements are missing a second payment.
  for (const old of metadata) {
    const fs = old.refunds || [];
    const final = fs[fs.length - 1];
    if (
      !final ||
      final.refundType !== 'FULL' ||
      fs.some((f) => f.status !== 'MANUAL_REQUIRED' || f.externalRefundId)
    )
      continue;
    const originals = rows.filter(
      (r) => r.receipt?.orderId === old.id && r.receipt.cents > 0,
    );
    if (!originals.length || originals.some((r) => r.decision)) continue;
    const paid = originals.reduce((n, r) => n + r.receipt.cents, 0);
    const refund = fs.reduce(
      (n, r) => n + Math.round(Number(r.amount) * 100),
      0,
    );
    const near = rows
      .filter(
        (r) =>
          !r.decision &&
          r.receipt?.kind === 'INITIAL' &&
          r.receipt.cents > 0 &&
          ((left.has(r) && r.status === 'systemOnly') ||
            ['offset', 'ambiguous'].includes(r.status)) &&
          order(r) &&
          order(r).id !== old.id &&
          anchor(r) >= +final.createdAt &&
          anchor(r) - +final.createdAt <= 10 * 60000,
      )
      .sort((a, b) => anchor(a) - anchor(b));
    const identityMatch = (r: Row) => compare(old, order(r));
    const first =
      near.find((r) => identityMatch(r) && r.receipt.cents >= paid) ||
      near.find(
        (r) =>
          identityMatch(r) ||
          (!/^\d{5,32}$/.test(old.customerGameId?.trim() || '') &&
            !old.customerUserId &&
            old.projectId === order(r).projectId &&
            team(old) &&
            team(old) === team(order(r)) &&
            anchor(r) - +final.createdAt <= 120000),
      );
    if (!first) continue;
    const second =
      first.receipt.cents < paid &&
      near.find(
        (r) =>
          r !== first &&
          compare(order(first), order(r)) &&
          r.receipt.cents + first.receipt.cents === paid,
      );
    const extra = first.receipt.cents - paid;
    const topup =
      extra > 0 &&
      bills()
        .filter((b) => b.bill.cents === extra)
        .sort((a, b) => gap(first, a) - gap(first, b))[0];
    if ((extra < 0 && !second) || (extra > 0 && !topup)) continue;
    const related = [
      ...originals,
      first,
      ...(second ? [second] : []),
      ...(topup ? [topup] : []),
    ];
    if (
      !related.some((r) => left.has(r)) ||
      related.some((r) => delta(r) !== 0 && !left.has(r))
    )
      continue;
    const reason = [
      (identityMatch(first) || '相同项目和服务团队，原单客户身份待核实') +
        '。退单 ' +
        Math.round((anchor(first) - +final.createdAt) / 1000) +
        ' 秒后再次派单。',
      '原单累计收款 ' +
        yuan(paid) +
        '，' +
        (second
          ? '两张新单合计等于原单。'
          : topup
            ? '另有 ' + yuan(extra) + ' 流水可能补足新单。'
            : '新单与原单等额。'),
      '系统登记退单 ' + yuan(refund) + '，尚需核实有无实际退钱。',
    ];
    if (refund !== paid)
      reason.push(
        '退单与原收款相差 ' +
          yuan(Math.abs(refund - paid)) +
          '，重点检查小时单补收。',
      );
    if (
      related.some(
        (r) =>
          r.status === 'ambiguous' ||
          (r.bill &&
            rows.some((x) => x !== r && x.bill?.cents === r.bill.cents)),
      )
    )
      reason.push('同额流水可能归属其他订单，请逐笔核实，不能重复使用。');
    const competing = rows.filter(
      (x) =>
        x.bill &&
        !related.includes(x) &&
        related.some(
          (r) =>
            r.receipt?.cents === x.bill.cents &&
            Math.abs(clock(r.receipt.time) - clock(x.bill.time)) < 3600000,
        ),
    );
    if (competing.length) reason.push('附近另有同额收款，关联记录仅供比对。');
    const card = analysis.cards.find(
      (c) =>
        c.exchange?.refund.orderId === old.id &&
        c.orders[0]?.orderId === first.receipt.orderId,
    );
    add(
      related.filter((r) => left.has(r)),
      second
        ? '退单后疑似拆成两单'
        : topup
          ? '疑似保留原款并补差价'
          : '疑似退单重派',
      reason,
      '请原客服核实退款凭证、新单付款和原款去向。确认前不要再次退款。',
      0,
      card?.id,
      [...related, ...competing],
    );
  }
  for (const r of orders()) {
    const near = bills().filter(
      (b) => gap(r, b) <= 15 * 60000 && b.bill.cents < r.receipt.cents,
    );
    if (!near.some((b) => b.refundTrace)) continue;
    const pairs = near.flatMap((x, i) =>
      near
        .slice(i + 1)
        .filter(
          (y) =>
            (x.refundTrace || y.refundTrace) &&
            x.bill.cents + y.bill.cents === r.receipt.cents,
        )
        .map((y) => [x, y]),
    );
    if (pairs.length === 1) {
      const [a, b] = pairs[0];
      add(
        [r, a, b],
        '部分退款后分笔付款吻合',
        [
          '两笔收款均在派单或确认收款前后 15 分钟内，退款后 ' +
            yuan(a.bill.cents) +
            ' + ' +
            yuan(b.bill.cents) +
            ' = ' +
            yuan(r.receipt.cents) +
            '。金额吻合，付款人待确认。',
        ],
        '在资金池组合试算，核实付款人及两笔凭证后整组核销。',
        1,
      );
    }
  }
  // Prefer exact bundles with a shared identity before proximity alone.
  for (const id of analysis.plan) {
    const c = analysis.cards.find((x) => x.id === id);
    if (!c || !['combine', 'split', 'delayed'].includes(c.kind) || c.difference)
      continue;
    const members = [
      ...c.orders.map((o) => orders().find((r) => r.receipt.id === o.id)),
      ...c.bills.map((b) => bills().find((r) => r.bill.key === b.key)),
    ];
    if (members.some((r) => !r)) continue;
    if (
      c.kind === 'combine' &&
      new Set(
        c.orders
          .map((o) => meta.get(o.orderId)?.customerUserId)
          .filter(Boolean),
      ).size > 1
    )
      continue;
    add(
      members,
      c.kind === 'combine'
        ? '疑似同客户合并付款'
        : c.kind === 'split'
          ? '疑似分笔付款'
          : '同额付款时间有出入',
      [c.reason],
      c.next,
      1,
      c.id,
    );
  }
  // Stronger exchange and existing exact evidence always takes precedence.
  for (const p of suggestBundles(day, [...left], locked, meta)) {
    if (!p.members.every((r) => left.has(r))) continue;
    const task = add(
      p.members,
      p.title,
      p.reasons,
      '核实付款人、每笔用途和完整流水，确认前仍保留全部待办。',
      1,
    );
    task.bundle = p.seed;
    for (const [i, t] of p.seed.targets.entries()) {
      const kind =
        t.kind === 'RECHARGE'
          ? '充值'
          : t.kind === 'SUPPLEMENT'
            ? '补收'
            : '首款';
      task.orders[i].channel = kind + ' · ' + task.orders[i].channel;
      task.cases[i].label = t.serial + ' ' + kind + ' ' + t.time.slice(11);
    }
  }
  for (const r of orders()) {
    if (!left.has(r)) continue;
    const value = r.receipt.cents;
    const near = bills()
      .filter((b) => gap(r, b) <= 15 * 60000)
      .sort((a, b) => gap(r, a) - gap(r, b));
    const pair = near.filter((b) => b.bill.cents < value);
    if (
      pair.length === 2 &&
      Math.abs(clock(pair[0].bill.time) - clock(pair[1].bill.time)) <= 600000 &&
      pair[0].bill.cents + pair[1].bill.cents > value &&
      pair[0].bill.cents + pair[1].bill.cents <= value * 1.5
    ) {
      add(
        [r, ...pair],
        '两笔付款可能有余款',
        [
          '派单或确认收款前后 15 分钟内有两笔小额流水，合计超过订单金额。付款人尚未确认。',
        ],
        '分别查两笔付款人和用途，核实余款是否属于同一客户。',
        1,
      );
      continue;
    }
    const b = near.find(
      (b) =>
        gap(r, b) <= 180000 &&
        Math.abs(value - b.bill.cents) <= Math.min(value * 0.15, 5000),
    );
    if (b)
      add(
        [r, b],
        '金额与实收接近，需核价',
        [
          '距派单或确认收款仅 ' +
            Math.round(gap(r, b) / 1000) +
            ' 秒。时间接近不能证明付款归属。',
        ],
        '查成交价、付款人和补差记录。',
        1,
      );
  }
  for (const r of [...left]) {
    const card =
      analysis.cards.find(
        (c) =>
          c.kind === 'duplicate' &&
          c.orders.some((o) => o.id === r.receipt?.id),
      ) ||
      analysis.cards.find(
        (c) => c.exchange && c.orders.some((o) => o.id === r.receipt?.id),
      );
    const positive = r.bill?.cents > 0 && !r.receipt;
    const initial =
      r.receipt?.kind === 'INITIAL' && r.receipt.cents > 0 && !r.bill;
    const early = initial && r.receipt.time.slice(11, 16) < '01:00';
    const prior = shanghaiReceiptDay(
      new Date(clock(day + ' 00:00:00') - 86400000),
    );
    const reason = [
      card?.reason ||
        (positive
          ? '尚无独立订单或充值记录与此流水核平。'
          : initial
            ? '系统记为已收，未找到独立付款依据。'
            : '核对原始记录和支付渠道。'),
    ];
    if (early)
      reason.push(
        '收款记录接近零点。' +
          (days.includes(prior)
            ? '请查前一晚的付款。'
            : prior + ' 缺少账单，尚不能排除跨日付款。'),
      );
    const rounds = order(r)?.dispatches || [];
    const archived = rounds.find(wasArchived);
    const resumed =
      archived && rounds.find((d) => d.assignedAt > archived.archivedAt);
    if (archived)
      reason.push(
        local(archived.archivedAt) +
          ' 存单' +
          (resumed ? '，' + local(resumed.assignedAt) + ' 续派' : '') +
          (resumed
            ? '。请核对原款凭证，不重复计算续派。'
            : '。请核对原款凭证。'),
      );
    if (early && !days.includes(prior))
      reason.push(
        '先补录 ' + prior + ' 的收钱吧原始明细，再排查午夜前后付款。',
      );
    const related = rows.filter(
      (x) =>
        x !== r &&
        x.receipt?.orderId !== r.receipt?.orderId &&
        (card?.related.some((o) => x.receipt?.id === o.id) ||
          (initial &&
            compare(order(r), order(x)) &&
            Math.abs(anchor(r) - anchor(x)) < 6 * 3600000)),
    );
    if (related.length && initial)
      reason.push('附近有同客户订单，核对续单、存单或原款转抵。');
    const occupied = initial
      ? rows.filter((x) => x.receipt && x.bill?.cents === r.receipt.cents)
      : [];
    if (occupied.length)
      reason.push(
        '当日另有 ' + occupied.length + ' 笔同额流水已有配对，不能直接复用。',
      );
    add(
      [r],
      card?.kind === 'duplicate'
        ? '疑似重复派单'
        : initial && resumed
          ? '存单续派，核实原款'
          : positive
            ? '收款待认领'
            : early
              ? '查前一晚付款'
              : initial
                ? '已记收款，缺付款依据'
                : '差额待核',
      reason,
      card?.next ||
        (positive
          ? '向收款方核实付款人、充值、预存或历史欠款。认领前勿充值。'
          : '向派单客服索取付款凭证，核实原单及换单记录。'),
      Math.abs(delta(r)) >= 20000 || card ? 0 : 1,
      card?.id,
      [...related, ...occupied.slice(0, 3)],
    );
  }
  return tasks.sort(
    (a, b) =>
      a.priority - b.priority ||
      Math.abs(b.difference) - Math.abs(a.difference),
  );
}

import { partialPairs } from './sqb-partial';
import { exchangeLeads, type Exchange } from './sqb-exchange';
import type { ExchangeSource } from './sqb-exchange-source';
import { createHash } from 'node:crypto';
import type { Bill } from './sqb-import';
import type { Receipt } from './sqb-match';
import { delta, identity, Row } from './sqb-follow';
import { shanghaiReceiptDay } from './receipt-reconciliation';

export type Meta = {
  id: number;
  customerGameId: string | null;
  customerUserId?: number | null;
  customerOriginalIdentifier?: string | null;
  openedAt: Date;
  projectSnapshot: unknown;
};
type Kind =
  | 'exchange'
  | 'delayed'
  | 'combine'
  | 'overpay'
  | 'different'
  | 'split'
  | 'partial'
  | 'short'
  | 'duplicate'
  | 'later'
  | 'unpaired'
  | 'contested';
const clock = (s: string) => Date.parse(s.replace(' ', 'T') + '+08:00') / 1000;
const gap = (a: { time: string }, b: { time: string }) =>
  Math.abs(clock(a.time) - clock(b.time));
const total = (a: { cents: number }[]) => a.reduce((n, r) => n + r.cents, 0);
const eligible = (r: Row) =>
  !r.decision &&
  r.receipt?.orderId &&
  r.receipt.cents > 0 &&
  ['INITIAL', 'SUPPLEMENT'].includes(r.receipt.kind);
const free = (r: Row) =>
  r.status === 'billOnly' &&
  !r.decision &&
  r.bill?.cents > 0 &&
  !r.candidates?.length;
function* sets<T>(items: T[]) {
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++) {
      yield [items[i], items[j]];
      for (let k = j + 1; k < items.length; k++)
        yield [items[i], items[j], items[k]];
    }
}
export function analyse(
  day: string,
  rows: Row[],
  metadata: Meta[],
  adjacent: Row[] = [],
  locked = new Set<string>(),
  dispatches = new Map<number, string>(),
  sources: ExchangeSource[] = [],
  history: Row[] = [],
) {
  const meta = new Map(metadata.map((o) => [o.id, o]));
  const customer = (r: Receipt) => {
    const id = meta.get(r.orderId)?.customerGameId?.trim();
    return /^\d{5,32}$/.test(id || '') && !/^0+$/.test(id) ? id : undefined;
  };
  // A manual confirmation is an observation, not the moment money arrived.
  const dispatch = (r: Receipt) =>
    r.kind === 'INITIAL' ? dispatches.get(r.orderId) : undefined;
  const distance = (r: Receipt, b: Bill) => {
    const anchor = dispatch(r),
      confirmed = clock(r.time),
      paid = clock(b.time);
    if (!anchor) return gap(r, b);
    const assigned = clock(anchor);
    const edge = Math.min(
      Math.abs(assigned - paid),
      Math.abs(confirmed - paid),
    );
    return assigned <= paid && paid <= confirmed ? edge * 0.25 : edge;
  };
  const describe = (r: Receipt) => {
    const m = meta.get(r.orderId);
    const project = (m?.projectSnapshot as { name?: string })?.name;
    return {
      ...r,
      assigned: dispatch(r),
      opened: m?.openedAt ? shanghaiReceiptDay(m.openedAt) : undefined,
      project: typeof project === 'string' ? project : undefined,
    };
  };
  const partials = partialPairs(rows).filter(
    ({ order, flow }) =>
      !locked.has(identity(day, order)) && !locked.has(identity(day, flow)),
  );
  const reduced = new Set(partials.flatMap(({ order, flow }) => [order, flow]));
  const orders = rows
    .filter((r) => !reduced.has(r) && eligible(r) && r.status === 'systemOnly')
    .map((r) => r.receipt);
  const bills = rows
    .filter((r) => !reduced.has(r) && free(r))
    .map((r) => r.bill);
  const cards: {
    id: string;
    kind: Kind;
    orders: ReturnType<typeof describe>[];
    bills: Bill[];
    related: ReturnType<typeof describe>[];
    relatedBills: Bill[];
    reason: string;
    next: string;
    difference: number;
    confirmable: boolean;
    priority: number;
    conflict: boolean;
    exchange?: Exchange;
  }[] = [];
  const add = (
    kind: Kind,
    rs: Receipt[],
    bs: Bill[],
    reason: string,
    next: string,
    priority: number,
    related: Receipt[] = [],
    relatedBills: Bill[] = [],
    exchange?: Exchange,
  ) => {
    const difference =
      total(bs) - total(rs) - (exchange?.included ? exchange.refund.cents : 0);
    const members = [
      ...rs.map((receipt) => identity(day, { status: '', receipt })),
      ...bs.map((bill) => identity(day, { status: '', bill })),
    ];
    if (exchange) {
      members.push(
        identity(exchange.refund.time.slice(0, 10), {
          status: '',
          receipt: exchange.refund,
        }),
      );
      if (exchange.original)
        members.push(
          identity(exchange.original.time.slice(0, 10), {
            status: '',
            receipt: exchange.original,
          }),
        );
      if (exchange.payment)
        members.push(
          identity(exchange.payment.day, {
            status: '',
            bill: exchange.payment,
          }),
        );
    }
    const blocked = members.some((id) => locked.has(id));
    const id = createHash('sha256')
      .update(
        JSON.stringify([
          day,
          kind,
          rs.map((r) => [r.id, r.time, r.cents, customer(r)]),
          bs.map((b) => [b.key, b.time, b.cents]),
          // One order can have multiple duplicate or cross-day leads. Each
          // needs a separate card, but only one can explain the balance.
          related.map((r) => r.id),
          relatedBills.map((b) => b.key),
          ...(exchange
            ? [
                exchange.refund.exchangeVersion,
                exchange.refund.id,
                exchange.included,
                exchange.priorRefundDay,
                exchange.payment?.day,
                exchange.payment?.key,
                exchange.original?.id,
                exchange.alreadyReviewed,
              ]
            : []),
        ]),
      )
      .digest('hex');
    cards.push({
      kind,
      id,
      orders: rs.map(describe),
      bills: bs,
      related: related.map(describe),
      relatedBills,
      reason,
      next: blocked ? '该项已进入补收流程，请在跨日待核查中复核。' : next,
      difference,
      priority,
      exchange,
      confirmable: exchange
        ? !blocked && !exchange.block
        : !blocked &&
          !difference &&
          ['combine', 'different', 'split', 'delayed'].includes(kind),
      conflict: false,
    });
  };
  for (const { order, flow, trial } of partials) {
    add(
      'partial',
      [order.receipt],
      [flow.bill],
      '原记录 ¥' +
        (trial.original / 100).toFixed(2) +
        '，待确认退款 ¥' +
        (trial.pending / 100).toFixed(2) +
        '，剩余金额与收钱吧流水一致，收款时间相差 ' +
        trial.seconds +
        ' 秒。',
      '请核对付款凭证和实际退款记录。若只收了剩余金额，请勿再次退款。核实前保留差额。',
      0,
    );
  }
  const replacements = exchangeLeads(
    day,
    rows,
    meta,
    sources,
    orders,
    bills,
    history,
  );
  for (const { order, bill, exchange } of replacements) {
    add(
      'exchange',
      [order],
      bill ? [bill] : [],
      exchange.evidence,
      exchange.block || '核实原单未退回客户、已转至新单，并核对付款凭证。',
      exchange.block ? 3 : 0,
      [],
      [],
      exchange,
    );
  }
  // Remaining equal amounts compete across the whole day. Display alternatives,
  // but never consume a payment here or let a stale suggestion alter the ledger.
  for (const b of bills) {
    const equal = orders
      .filter((r) => r.cents === b.cents)
      .sort(
        (a, c) => distance(a, b) - distance(c, b) || a.id.localeCompare(c.id),
      );
    for (const r of equal.slice(0, 3)) {
      const seconds = clock(r.time) - clock(b.time),
        minutes = Math.round(Math.abs(seconds) / 60);
      const duration =
        (minutes >= 60 ? Math.floor(minutes / 60) + ' 小时 ' : '') +
        (minutes % 60) +
        ' 分钟';
      const assigned = dispatch(r);
      const inService =
        assigned && clock(assigned) <= clock(b.time) && seconds >= 0;
      add(
        'delayed',
        [r],
        [b],
        '金额一致。' +
          (inService ? '客户可能在派单后付款，客服稍后才确认。' : '') +
          '收钱吧到账比系统记录' +
          (seconds >= 0 ? '早' : '晚') +
          duration +
          '。' +
          (equal.length > 1
            ? '有 ' + equal.length + ' 张同额订单，优先比较派单和确认时间。'
            : ''),
        '查付款凭证上的流水号，确认这笔钱对应此订单。',
        2,
      );
    }
  }
  const nearest = <T extends { time: string }>(
    a: T[],
    b: { time: string },
    limit: number,
  ) =>
    a
      .filter((x) => gap(x, b) <= limit)
      .sort((x, y) => gap(x, b) - gap(y, b))
      .slice(0, 24);
  for (const b of bills) {
    const pool = orders
      .filter((r) => r.cents < b.cents)
      .sort((a, c) => distance(a, b) - distance(c, b))
      .slice(0, 24);
    const singles = pool.filter(
      (r) =>
        customer(r) &&
        b.cents - r.cents <= Math.min(5000, b.cents * 0.05) &&
        distance(r, b) <= 3600,
    );
    for (const r of singles.slice(0, 3))
      add(
        'overpay',
        [r],
        [b],
        '流水略高于同一时段的订单金额，请先核实付款人和收款凭证。',
        '核实客户多付后，可充入会员余额或登记客服余额备注。',
        4,
      );
    const options: {
      group: Receipt[];
      same: boolean;
      known: boolean;
      diff: number;
      distance: number;
    }[] = [];
    for (const group of sets(pool)) {
      const ids = group.map(customer),
        known = ids.every(Boolean),
        same = known && new Set(ids).size === 1;
      const diff = Math.abs(total(group) - b.cents),
        distance = Math.max(...group.map((r) => gap(r, b)));
      if (
        !same &&
        (diff ||
          group.length > 2 ||
          (distance > 1800 &&
            (distance > 6 * 3600 ||
              gap(group[0], group[1]) > 900 ||
              group[0].staff !== group[1].staff)))
      )
        continue;
      if (diff && (diff > Math.min(5000, b.cents * 0.05) || distance > 3600))
        continue;
      options.push({ group, same, known, diff, distance });
    }
    for (const o of options
      .sort(
        (a, b) =>
          Number(b.same) - Number(a.same) ||
          a.diff - b.diff ||
          a.distance - b.distance,
      )
      .slice(0, 3)) {
      const other = o.same
        ? []
        : rows.filter(
            (x) =>
              eligible(x) &&
              ['offset', 'ambiguous'].includes(x.status) &&
              x.bill &&
              gap(x.bill, b) <= 3600 &&
              o.group.some(
                (r, i) =>
                  r.cents === x.receipt.cents &&
                  customer(o.group[1 - i]) &&
                  customer(o.group[1 - i]) === customer(x.receipt),
              ),
          );
      const text = o.same
        ? '订单的准确游戏 ID 相同'
        : o.known
          ? '订单的游戏 ID 不同'
          : '缺少可比对的准确游戏 ID';
      add(
        o.same ? 'combine' : 'different',
        o.group,
        [b],
        text +
          '，' +
          (o.diff ? '合计与流水仍有差额' : '合计与流水一致') +
          '，最远相隔 ' +
          Math.ceil(o.distance / 60) +
          ' 分钟。' +
          (other.length
            ? '另有已试配的同额订单与组内另一单游戏 ID 一致，需排除错配。'
            : ''),
        o.same && total(o.group) < b.cents
          ? '核实客户多付后，可充入会员余额或登记客服余额备注。'
          : o.diff
            ? '核对两边的明细，查清差额对应哪笔费用。'
            : o.same
              ? '核实付款凭证是否覆盖以下全部订单。'
              : '检查代付或拼单凭证，不能仅凭金额认定合付。',
        o.same && !o.diff ? 1 : o.diff ? 4 : 3,
        other.map((x) => x.receipt),
        other.map((x) => x.bill),
      );
    }
  }
  const seen = new Set<string>();
  for (const r of orders) {
    const near = nearest(
      bills.filter((b) => b.cents < r.cents),
      r,
      86400,
    );
    const splits = [...sets(near)]
      .filter(
        (group) =>
          total(group) === r.cents &&
          (group.every((b) => distance(r, b) <= 3600) ||
            group.every((b) => gap(b, group[0]) <= 900) ||
            group.every(
              (b) =>
                dispatch(r) &&
                clock(dispatch(r)) <= clock(b.time) &&
                clock(b.time) <= clock(r.time),
            )),
      )
      .slice(0, 3);
    for (const group of splits)
      add(
        'split',
        [r],
        group,
        '同日多笔流水相加与订单金额相同，请核对是否由客户分开付款。',
        '逐笔核对付款方、流水号和收款凭证。',
        2,
      );
    if (
      !splits.length &&
      near.length &&
      gap(near[0], r) <= 90 &&
      !replacements.some(
        (x) => x.order.id === r.id && x.bill?.key === near[0].key,
      )
    )
      add(
        'short',
        [r],
        [near[0]],
        '收款时间只差 ' + gap(near[0], r) + ' 秒，流水小于订单实付。',
        '先查有没有换单抵款，再看客户是否分了几次付清。',
        4,
      );
    const same = rows.filter(
      (x) =>
        eligible(x) &&
        x.receipt.id !== r.id &&
        x.receipt.orderId !== r.orderId &&
        x.receipt.cents === r.cents &&
        customer(r) &&
        customer(r) === customer(x.receipt),
    );
    for (const x of same) {
      const key = [r.id, x.receipt.id].sort().join('|');
      if (seen.has(key)) continue;
      if (
        !x.bill &&
        cards.some(
          (c) =>
            c.kind === 'combine' &&
            !c.difference &&
            [r.id, x.receipt.id].every((id) =>
              c.orders.some((o) => o.id === id),
            ),
        )
      )
        continue;
      seen.add(key);
      add(
        'duplicate',
        [r],
        [],
        (r.kind === 'SUPPLEMENT' && describe(r).opened < day
          ? '跨日补款。'
          : '') +
          '同一游戏 ID 有两条等额收款记录。' +
          (x.bill
            ? '另一条已试配流水，该流水不能重复使用。'
            : '两条记录均缺少独立收款依据。'),
        '查两笔付款凭证，确认有没有把同一笔钱记了两次。',
        0,
        [x.receipt],
        x.bill ? [x.bill] : [],
      );
    }
    const opened = describe(r).opened;
    if (opened && opened < day && r.kind === 'SUPPLEMENT' && !same.length)
      add(
        'later',
        [r],
        [],
        '订单在 ' + opened + ' 开立，本日记录补款。',
        '检查跨日续时记录、原单首款和补收流水。',
        4,
      );
    for (const x of adjacent
      .filter((x) => free(x) && x.bill.day > day && x.bill.cents === r.cents)
      .slice(0, 3))
      add(
        'later',
        [r],
        [],
        '后续交易日有同额未关联流水，尚未验证付款归属。',
        '在跨日待核查中登记补收日期和完整流水号，核验后再抵消。',
        4,
        [],
        [x.bill],
      );
  }
  for (const b of bills) {
    for (const x of adjacent
      .filter(
        (x) =>
          eligible(x) &&
          x.status === 'systemOnly' &&
          x.receipt.time.slice(0, 10) < day &&
          x.receipt.cents === b.cents,
      )
      .slice(0, 3))
      add(
        'later',
        [],
        [b],
        '此前未核平订单与本日流水同额。',
        '回到原订单登记补收并核验凭证。',
        4,
        [x.receipt],
      );
  }
  for (const row of rows) {
    if (row.status === 'ambiguous')
      add(
        'contested',
        [row.receipt],
        [row.bill],
        '多笔同额记录争用，当前按时间试配。',
        '在逐笔核查中查看凭证并确认归属。',
        7,
      );
  }
  const usedR = new Set(cards.flatMap((c) => c.orders.map((r) => r.id))),
    usedB = new Set(cards.flatMap((c) => c.bills.map((b) => b.key)));
  for (const c of cards)
    if (c.exchange?.included) usedR.add(c.exchange.refund.id);
  for (const row of rows) {
    if (
      (row.decision && row.status !== 'changed') ||
      !delta(row) ||
      (row.receipt && usedR.has(row.receipt.id)) ||
      (row.bill && usedB.has(row.bill.key))
    )
      continue;
    add(
      'unpaired',
      row.receipt ? [row.receipt] : [],
      row.bill ? [row.bill] : [],
      '未找到可确定的组合。',
      '核对付款时间、金额和原始收款凭证。',
      6,
    );
  }
  const counts = new Map<string, number>();
  const keys = (c: (typeof cards)[number]) => [
    ...c.orders.map((r) => 'r' + r.id),
    ...c.bills.map((b) => 'b' + b.key),
    ...(c.exchange ? ['r' + c.exchange.refund.id] : []),
  ];
  for (const c of cards)
    for (const key of keys(c)) counts.set(key, (counts.get(key) || 0) + 1);
  for (const c of cards) c.conflict = keys(c).some((k) => counts.get(k) > 1);
  // Produce one non-overlapping explanation. Other possible pairings remain
  // inspectable, and neither this choice nor its ranking is a review decision.
  const plan: string[] = [];
  const claimed = new Set<string>();
  const rank = (c: (typeof cards)[number]) =>
    c.kind === 'delayed' ? 1.5 : c.kind === 'duplicate' ? 4.5 : c.priority;
  for (const c of [...cards].sort((a, b) => rank(a) - rank(b))) {
    if (c.kind === 'contested' || keys(c).some((k) => claimed.has(k))) continue;
    plan.push(c.id);
    keys(c).forEach((k) => claimed.add(k));
  }
  for (const r of rows) {
    if (
      !delta(r) ||
      ['reviewed', 'recovered', 'grouped'].includes(r.status) ||
      (r.receipt && claimed.has('r' + r.receipt.id)) ||
      (r.bill && claimed.has('b' + r.bill.key))
    )
      continue;
    add(
      'unpaired',
      r.receipt ? [r.receipt] : [],
      r.bill ? [r.bill] : [],
      '其他候选已占用同额记录，这笔仍未对上。',
      '查原始凭证，排除同额错配。',
      6,
    );
    plan.push(cards[cards.length - 1].id);
  }
  return {
    plan,
    day,
    difference: rows.reduce((a, r) => a + delta(r), 0),
    negative: rows
      .filter((r) => !['recovered', 'reviewed', 'grouped'].includes(r.status))
      .reduce((a, r) => a + Math.min(0, delta(r)), 0),
    positive: rows
      .filter((r) => !['recovered', 'reviewed', 'grouped'].includes(r.status))
      .reduce((a, r) => a + Math.max(0, delta(r)), 0),
    cards: cards.sort((a, b) => a.priority - b.priority),
  };
}

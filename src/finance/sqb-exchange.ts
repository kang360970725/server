import type { ExchangeSource } from './sqb-exchange-source';
import type { Receipt } from './sqb-match';
import type { Bill } from './sqb-import';
import type { Row } from './sqb-follow';
import type { Meta } from './sqb-analysis';

export type Exchange = {
  refund: ExchangeSource['refund'];
  state: ExchangeSource['state'];
  included: boolean;
  evidence: string;
  block?: string;
  original?: Receipt;
  payment?: Bill;
  alreadyReviewed?: boolean;
};

export function hasReversal(source: ExchangeSource, ...bills: Bill[]) {
  return bills.some((b) =>
    b?.refs.some((ref) => source.negativeRefs?.has(ref)),
  );
}

const normalized = (s?: string) => s?.trim().toLowerCase();
function game(value?: string) {
  const id = normalized(value);
  return /^\d{5,32}$/.test(id || '') && !/^0+$/.test(id) ? id : undefined;
}
export function sameCustomer(
  source: ExchangeSource,
  target: Pick<
    Meta,
    'customerUserId' | 'customerGameId' | 'customerOriginalIdentifier'
  >,
) {
  const a = game(source.customerGameId),
    b = game(target?.customerGameId);
  if (
    source.customerUserId &&
    target?.customerUserId &&
    source.customerUserId !== target.customerUserId
  )
    return;
  if (a && b && a !== b) return;
  if (source.customerUserId && source.customerUserId === target?.customerUserId)
    return '会员一致';
  if (a && a === b) return '游戏 ID 一致';
  const original = normalized(source.originalIdentifier);
  if (
    original &&
    original === normalized(target?.customerOriginalIdentifier) &&
    !['未指定', '未知', '无', '暂无', '临时', '-', '0'].includes(original)
  )
    return '原始客户标识相同，须再核实客户身份';
}

// Evidence only. An unposted refund never becomes a negative ledger entry.
export function exchangeLeads(
  day: string,
  rows: Row[],
  meta: Map<number, Meta>,
  sources: ExchangeSource[],
  orders: Receipt[],
  bills: Bill[],
) {
  const result: {
    order: Receipt;
    bill: Bill;
    exchange: Exchange;
    distance: number;
  }[] = [];
  if (!sources.length) return result;
  const pairs = rows.filter(
    (r) =>
      r.status === 'amount' &&
      !r.decision &&
      r.receipt?.kind === 'INITIAL' &&
      r.bill?.cents > 0,
  );
  const byAmount = new Map<number, Bill[]>();
  for (const b of bills) {
    if (!byAmount.has(b.cents)) byAmount.set(b.cents, []);
    byAmount.get(b.cents).push(b);
  }
  const available = [...orders, ...pairs.map((r) => r.receipt)];
  for (const source of sources) {
    const { refund } = source;
    const existing = rows.find((r) => r.receipt?.id === refund.id);
    if (
      existing &&
      (existing.decision ||
        existing.bill ||
        existing.status !== 'systemOnly' ||
        existing.receipt.cents !== refund.cents)
    )
      continue;
    const original = rows.find(
      (r) =>
        r.receipt?.orderId === refund.orderId && r.receipt.kind === 'INITIAL',
    );
    const paid = original?.bill;
    for (const order of available) {
      if (
        !order.orderId ||
        order.orderId === refund.orderId ||
        order.kind !== 'INITIAL' ||
        order.refundStatus ||
        ['REFUNDED', 'CANCELLED'].includes(order.orderStatus) ||
        order.cents <= -refund.cents ||
        (original && original.receipt.time > order.time)
      )
        continue;
      const customer = sameCustomer(source, meta.get(order.orderId));
      if (!customer) continue;
      const direct = pairs.find((r) => r.receipt.id === order.id);
      const amount = order.cents + refund.cents;
      for (const bill of direct ? [direct.bill] : byAmount.get(amount) || []) {
        if (bill.cents !== amount || bill.key === paid?.key || bill.day !== day)
          continue;
        let block = source.block;
        if (!block && hasReversal(source, paid, bill))
          block = '已有与原款或补差关联的退款流水，不能抵用。';
        if (!block && !refund.time.startsWith(day))
          block = '原退单与新单跨日，需核对两日原始收支。';
        if (
          !block &&
          (!original ||
            !paid ||
            !['matched', 'offset', 'ambiguous', 'reviewed'].includes(
              original.status,
            ) ||
            original.receipt.cents !== -refund.cents ||
            paid.cents !== -refund.cents ||
            !paid.refs[0] ||
            !bill.refs[0] ||
            paid.refs[0] === bill.refs[0])
        )
          block = '请先核实原单独立付款流水，不能重复使用已占用款项。';
        const time = (s: string) => Date.parse(s.replace(' ', 'T') + '+08:00');
        const distance = Math.abs(time(order.time) - time(bill.time)) / 1000;
        result.push({
          order,
          bill,
          distance,
          exchange: {
            refund,
            state: source.state,
            included: !!existing,
            block,
            original: original?.receipt,
            payment: paid,
            alreadyReviewed: original?.status === 'reviewed',
            evidence: [
              customer,
              source.hint,
              original?.status === 'ambiguous'
                ? '原款有多笔同额候选，请核对原付款流水号'
                : '',
              '补差到账与新单确认相隔' +
                (distance < 60
                  ? distance + ' 秒'
                  : Math.round(distance / 60) + ' 分钟'),
            ]
              .filter(Boolean)
              .join('。'),
          },
        });
      }
    }
  }
  return result.sort(
    (a, b) =>
      Number(!!a.exchange.block) - Number(!!b.exchange.block) ||
      a.distance - b.distance,
  );
}

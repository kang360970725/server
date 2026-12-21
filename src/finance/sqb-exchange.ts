import type { ExchangeSource } from './sqb-exchange-source';
import type { Receipt } from './sqb-match';
import type { Bill } from './sqb-import';
import type { Row } from './sqb-follow';
import type { Meta } from './sqb-analysis';

export type Exchange = {
  refund: ExchangeSource['refund'];
  state: ExchangeSource['state'];
  included: boolean;
  priorRefundDay?: string;
  evidence: string;
  block?: string;
  historyDay?: string;
  missingStatement?: boolean;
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
  history: Row[] = [],
) {
  const result: {
    order: Receipt;
    bill?: Bill;
    exchange: Exchange;
    distance: number;
  }[] = [];
  if (!sources.length) return result;
  const saved = new Set(history.map((r) => r.bill?.day).filter(Boolean));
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
    const refundDay = refund.time.slice(0, 10);
    const existing = (refundDay === day ? rows : history).find(
      (r) => r.receipt?.id === refund.id,
    );
    if (
      existing &&
      (existing.decision ||
        existing.bill ||
        existing.status !== 'systemOnly' ||
        existing.receipt.cents !== refund.cents)
    )
      continue;
    const original = (
      source.paymentDay && source.paymentDay !== day ? history : rows
    ).find(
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
        order.cents < -refund.cents ||
        (original && original.receipt.time > order.time)
      )
        continue;
      const customer = sameCustomer(source, meta.get(order.orderId));
      if (!customer) continue;
      const direct = pairs.find((r) => r.receipt.id === order.id);
      const amount = order.cents + refund.cents;
      // A like-for-like replacement has no second cash transaction.
      const candidates = direct
        ? [direct.bill]
        : amount === 0
          ? [undefined]
          : byAmount.get(amount) || [];
      for (const bill of candidates) {
        if (
          bill &&
          (bill.cents !== amount || bill.key === paid?.key || bill.day !== day)
        )
          continue;
        let block = source.block;
        if (
          original?.refundTrace ||
          (bill && rows.some((r) => r.bill?.key === bill.key && r.refundTrace))
        )
          block = '原款或补差涉及收钱吧退款，不能按原金额抵用。';
        if (!block && hasReversal(source, paid, bill))
          block = '已有与原款或补差关联的退款流水，不能抵用。';
        let historyDay: string | undefined;
        if (
          !block &&
          refundDay < day &&
          source.state === 'SUCCESS' &&
          !existing
        ) {
          historyDay = refundDay;
          block = saved.has(refundDay)
            ? '退单日已有账单，请核对退款记录。'
            : '请先补齐退单日 ' + refundDay + ' 的账单并核实退款记录。';
        }
        if (!block && source.paymentDay && source.paymentDay < day && !paid) {
          historyDay = source.paymentDay;
          block = saved.has(historyDay)
            ? '原付款日已有账单，未找到对应流水，请核对原单明细。'
            : '缺少 ' + historyDay + ' 的收钱吧账单，请补录后核实原单付款。';
        }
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
            (bill &&
              (!bill.refs[0] ||
                paid.refs.some((ref) => bill.refs.includes(ref)))) ||
            original.decision?.reason?.startsWith('组合核验 ') ||
            original.decision?.reason?.startsWith('补收核验 '))
        )
          block = '请先核实原单独立付款流水，不能重复使用已占用款项。';
        const time = (s: string) => Date.parse(s.replace(' ', 'T') + '+08:00');
        const distance =
          Math.abs(time(order.time) - time(bill?.time || refund.time)) / 1000;
        result.push({
          order,
          bill,
          distance,
          exchange: {
            refund,
            state: source.state,
            included: !!existing && refundDay === day,
            priorRefundDay:
              existing && refundDay !== day ? refundDay : undefined,
            block,
            historyDay,
            missingStatement: historyDay ? !saved.has(historyDay) : undefined,
            original: original?.receipt,
            payment: paid,
            alreadyReviewed: original?.status === 'reviewed',
            evidence: [
              customer,
              paid && paid.day !== day ? '原款到账日 ' + paid.day : '',
              source.hint,
              original?.status === 'ambiguous'
                ? '原款有多笔同额候选，请核对原付款流水号'
                : '',
              !bill
                ? '原单与新单等额，无需额外补差'
                : '补差到账与新单确认相隔' +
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

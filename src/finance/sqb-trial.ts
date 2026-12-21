import { storedWhere } from './payment-source';
import { trialOffsets } from './sqb-offset';
import type { PrismaService } from '../prisma/prisma.service';
import type { Bill } from './sqb-import';
import type { matchBills, Receipt } from './sqb-match';
import { receiptRange } from './receipt-reconciliation';

type Rows = ReturnType<typeof matchBills>;
const cents = (amount: unknown) => Math.round(Number(amount) * 100);
const timestamp = (value: string) =>
  Date.parse(value.replace(' ', 'T') + '+08:00');

// Context only. Neither order face values nor unpaid amounts are cash receipts.
export async function contextOrders(db: PrismaService, day: string) {
  const { startAt, endAt } = receiptRange({ startDate: day, endDate: day });
  const orders = await db.order.findMany({
    where: {
      openedAt: { gte: startAt, lt: endAt },
      NOT: storedWhere,
      status: { notIn: ['DRAFT', 'CANCELLED', 'REFUNDED'] },
      OR: [
        { isGifted: true },
        { orderSource: 'LIVE_LUCKY_BAG_GIFT' },
        { isPaid: false },
        { paymentTime: null },
      ],
    },
    select: {
      id: true,
      autoSerial: true,
      openedAt: true,
      status: true,
      isGifted: true,
      orderSource: true,
      isPaid: true,
      payStatus: true,
      receivableAmount: true,
      originalAmount: true,
      finalPayableAmount: true,
      giftedAmount: true,
      paidAmount: true,
      dispatcher: { select: { name: true } },
    },
    orderBy: { openedAt: 'asc' },
  });
  return orders.map((o) => {
    const kind =
      o.orderSource === 'LIVE_LUCKY_BAG_GIFT'
        ? '福袋免单'
        : o.isGifted
          ? '赠送免单'
          : o.isPaid
            ? '已收缺付款时间'
            : o.payStatus === 'SUCCESS'
              ? '支付状态冲突'
              : o.orderSource === 'STORE_PENDING_SETTLEMENT'
                ? '门店待结算'
                : '待收款';
    const value =
      o.isGifted || o.orderSource === 'LIVE_LUCKY_BAG_GIFT'
        ? Number(o.giftedAmount) ||
          Number(o.originalAmount) ||
          o.receivableAmount
        : o.isPaid
          ? o.paidAmount
          : Number(o.originalAmount) || Number(o.finalPayableAmount)
            ? Number(o.finalPayableAmount)
            : o.receivableAmount;
    return {
      kind,
      orderId: o.id,
      serial: o.autoSerial,
      status: o.status,
      staff: o.dispatcher?.name || '未指定',
      time: new Date(+o.openedAt + 28800000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' '),
      cents: cents(value),
    };
  });
}

type Context = Awaited<ReturnType<typeof contextOrders>>[number];
type BillLine = Pick<Bill, 'time' | 'refs' | 'cents'> & {
  adjacent?: Pick<Receipt, 'serial' | 'time' | 'cents' | 'orderId'>[];
};
type Group = {
  cents: number;
  bills: BillLine[];
  receipts: Receipt[];
  context: Context[];
};
export function explainTrial(
  rows: Rows,
  context: Context[],
  dispatches = new Map<number, string>(),
) {
  const { remaining, offsets } = trialOffsets(rows, dispatches);
  const groups = new Map<number, Group>();
  function group(value: number) {
    if (!groups.has(value))
      groups.set(value, { cents: value, bills: [], receipts: [], context: [] });
    return groups.get(value)!;
  }
  const confirmed: {
    bill: BillLine;
    receipt: Receipt & { installments?: ReturnType<typeof related> };
    difference: number;
  }[] = [];
  const included = new Set<number>();
  const installments = new Map<number, Receipt[]>();
  for (const { receipt: r } of rows) {
    if (
      !r?.orderId ||
      r.cents <= 0 ||
      !['INITIAL', 'SUPPLEMENT'].includes(r.kind || '')
    )
      continue;
    if (!installments.has(r.orderId)) installments.set(r.orderId, []);
    installments.get(r.orderId)!.push(r);
  }
  const related = (r: Receipt) => {
    const parts = r.orderId ? installments.get(r.orderId) : undefined;
    if (!parts || parts.length < 2) return undefined;
    return {
      count: parts.length,
      total: parts.reduce((n, p) => n + p.cents, 0),
    };
  };
  for (const row of remaining) {
    const { receipt, bill } = row;
    if (receipt?.orderId) included.add(receipt.orderId);
    if (bill && receipt) {
      confirmed.push({
        bill: { time: bill.time, refs: bill.refs, cents: bill.cents },
        receipt: { ...receipt, installments: related(receipt) },
        difference: bill.cents - receipt.cents,
      });
    } else if (bill)
      group(bill.cents).bills.push({
        time: bill.time,
        refs: bill.refs,
        cents: bill.cents,
        adjacent: row.candidates
          ?.filter((c) => !c.time.startsWith(bill.day))
          .map(({ serial, time, cents, orderId }) => ({
            serial,
            time,
            cents,
            orderId,
          })),
      });
    else if (receipt) group(receipt.cents).receipts.push(receipt);
  }
  for (const { receipt } of offsets)
    if (receipt.orderId) included.add(receipt.orderId);
  for (const o of context)
    if (!included.has(o.orderId)) group(o.cents).context.push(o);
  // A same-amount shortage is provable at group level only. Never allocate
  // one payment to several orders or mark a time-based guess as confirmed.
  const amounts = Array.from(groups.values(), (g) => {
    const times = g.bills.map((b) => timestamp(b.time));
    const claims = times.map(() => 0);
    const near = g.receipts.map((r) => {
      const at = timestamp(r.time);
      let nearest = -1,
        count = 0;
      times.forEach((time, i) => {
        const delta = Math.abs(time - at);
        if (nearest === -1 || delta < Math.abs(times[nearest] - at))
          nearest = i;
        if (delta <= 1800000) {
          claims[i]++;
          count++;
        }
      });
      return { nearest, count };
    });
    const receipts = g.receipts
      .map((r, i) => {
        const { nearest, count } = near[i];
        const shared =
          count > 0 &&
          times.some(
            (time, index) =>
              claims[index] > 1 &&
              Math.abs(timestamp(r.time) - time) <= 1800000,
          );
        const reason =
          nearest < 0
            ? '无剩余同额流水'
            : !count
              ? '同额超出30分钟'
              : shared
                ? '多单争用流水'
                : count > 1
                  ? '多笔同额候选'
                  : '时间接近待核实';
        return {
          ...r,
          assignedAt:
            r.kind === 'INITIAL' && r.orderId
              ? dispatches.get(r.orderId)
              : undefined,
          installments: related(r),
          nearest,
          count,
          reason,
          delay:
            nearest < 0 ? null : (timestamp(r.time) - times[nearest]) / 1000,
        };
      })
      .sort(
        (a, b) =>
          a.count - b.count || Math.abs(b.delay ?? 0) - Math.abs(a.delay ?? 0),
      );
    return {
      ...g,
      receipts,
      difference: g.cents * (g.bills.length - g.receipts.length),
    };
  }).sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference));
  return {
    amounts: amounts.filter(
      (g) => g.bills.length || g.receipts.length || g.context.length,
    ),
    confirmed,
    offsets: offsets.map((p) => ({
      ...p,
      receipt: { ...p.receipt, installments: related(p.receipt) },
    })),
  };
}

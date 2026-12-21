import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { manualChannels } from './sqb-duplicate-payment';
import { storedFields, isStored } from './payment-source';
import { shanghaiReceiptDay } from './receipt-reconciliation';

const cents = (n: unknown) => Math.round(Number(n ?? 0) * 100);
export function manualHourlyPaid(order: {
  projectSnapshot?: Prisma.JsonValue;
  project?: { billingMode: string };
  latestPayment?: { channel: string; amount: unknown };
  paidAmount?: unknown;
  isGifted?: boolean;
  balanceSettlementMode?: string;
  balanceReservationStatus?: string;
  memberBalanceReservation?: unknown;
}) {
  const mode =
    (order.projectSnapshot as { billingMode?: string })?.billingMode ||
    order.project?.billingMode;
  if (
    mode !== 'HOURLY' ||
    order.isGifted ||
    order.balanceSettlementMode === 'RESERVE_CAPTURE' ||
    order.balanceReservationStatus ||
    order.memberBalanceReservation ||
    !manualChannels.has(order.latestPayment?.channel)
  )
    return null;
  // paidAmount is cumulative. Neither settlementBaseAmount nor the last payment
  // is a running total. Never add the supplement to paidAmount a second time.
  return cents(order.paidAmount ?? order.latestPayment.amount);
}

type Receipt = { kind: string; amount: unknown };
export function receiptConflict(rows: Receipt[], paid: number) {
  return (
    rows.some((r) => r.kind === 'SUPPLEMENT') &&
    (rows.filter((r) => r.kind === 'INITIAL').length !== 1 ||
      rows.reduce((n, r) => n + cents(r.amount), 0) !== paid)
  );
}

const select = {
  ...storedFields,
  orderSource: true,
  id: true,
  autoSerial: true,
  paidAmount: true,
  openedAt: true,
  status: true,
  projectSnapshot: true,
  project: { select: { billingMode: true } },
  latestPayment: { select: { channel: true, amount: true } },
  refunds: {
    where: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } },
    orderBy: { id: 'asc' },
    select: {
      amount: true,
      status: true,
      refundType: true,
      channel: true,
      remainingAmount: true,
      createdAt: true,
    },
  },
} satisfies Prisma.OrderSelect;
type Order = Prisma.OrderGetPayload<{ select: typeof select }>;

export function inspectHourly(
  o: Order,
  receipts: (Receipt & { paidAt: Date })[],
) {
  const mode =
    (o.projectSnapshot as { billingMode?: string })?.billingMode ||
    o.project?.billingMode;
  if (
    mode !== 'HOURLY' ||
    isStored(o) ||
    (o.latestPayment && !manualChannels.has(o.latestPayment.channel)) ||
    o.refunds.some((f) => f.channel === 'SQB_DUPLICATE_VOID')
  )
    return;
  if (
    !o.latestPayment &&
    (o.refunds.some(
      (f) => !manualChannels.has(f.channel) && f.channel !== 'MANUAL_OFFLINE',
    ) ||
      o.orderSource !== 'CUSTOMER_SERVICE_MANUAL')
  )
    return;
  const paid = cents(o.paidAmount ?? o.latestPayment?.amount);
  const pending = o.refunds.reduce(
    (n, f) => n + (f.status === 'MANUAL_REQUIRED' ? cents(f.amount) : 0),
    0,
  );
  const confirmed = o.refunds.reduce(
    (n, f) => n + (f.status === 'SUCCESS' ? cents(f.amount) : 0),
    0,
  );
  const last = o.refunds[o.refunds.length - 1];
  const full =
    o.status === 'REFUNDED' || o.refunds.some((f) => f.refundType === 'FULL');
  // A later supplement does not invalidate the balance at the time of a partial refund.
  const later = receipts
    .filter(
      (r) => r.kind === 'SUPPLEMENT' && last && +r.paidAt > +last.createdAt,
    )
    .reduce((n, r) => n + cents(r.amount), 0);
  const gap =
    paid -
    confirmed -
    pending -
    (full ? 0 : cents(last?.remainingAmount) + later);
  const conflict = receiptConflict(receipts, paid);
  return {
    id: o.id,
    serial: o.autoSerial,
    day: shanghaiReceiptDay(o.openedAt),
    paid,
    confirmed,
    pending,
    gap,
    full,
    conflict,
    anomaly:
      !!gap ||
      conflict ||
      (full && (o.status !== 'REFUNDED' || last?.refundType !== 'FULL')) ||
      !last,
    refunds: o.refunds.map((f) => ({
      day: shanghaiReceiptDay(f.createdAt),
      cents: cents(f.amount),
      pending: f.status === 'MANUAL_REQUIRED',
      full: f.refundType === 'FULL',
    })),
  };
}

// Keyset pagination keeps the scan read-only and bounded even on large histories.
export async function hourlyAudit(
  db: Prisma.TransactionClient,
  before?: number,
) {
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
    throw new BadRequestException('分页参数无效');
  const orders = await db.order.findMany({
    where: {
      isTestPayment: false,
      isGifted: false,
      id: before ? { lt: before } : undefined,
      OR: [
        { status: 'REFUNDED' },
        {
          refunds: { some: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } } },
        },
      ],
    },
    select,
    orderBy: { id: 'desc' },
    take: 201,
  });
  const more = orders.length > 200;
  if (more) orders.pop();
  const receipts = await db.orderReceipt.findMany({
    where: {
      orderId: { in: orders.map((o) => o.id) },
      kind: { in: ['INITIAL', 'SUPPLEMENT'] },
    },
    select: { orderId: true, kind: true, amount: true, paidAt: true },
  });
  const checked = orders
    .map((o) =>
      inspectHourly(
        o,
        receipts.filter((r) => r.orderId === o.id),
      ),
    )
    .filter(Boolean);
  return {
    before: more ? orders[orders.length - 1].id : null,
    checked: checked.length,
    items: checked.filter((r) => r.anomaly),
  };
}

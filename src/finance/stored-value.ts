import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { receiptRange } from './receipt-reconciliation';
import { storedWhere } from './payment-source';

const select = {
  id: true,
  autoSerial: true,
  updatedAt: true,
  customerUserId: true,
  customerGameId: true,
  projectId: true,
  projectSnapshot: true,
  openedAt: true,
  status: true,
  paidAmount: true,
  paymentTime: true,
  balanceReservationStatus: true,
  balanceCapturedAmount: true,
  balancePendingSupplementAmount: true,
  dispatcher: { select: { name: true } },
  memberBalanceReservation: {
    select: {
      status: true,
      capturedAmount: true,
      reservedAmount: true,
      releasedAmount: true,
      capturedAt: true,
      userId: true,
    },
  },
  payments: {
    where: { status: 'SUCCESS', isTestPayment: false },
    select: { id: true, channel: true, amount: true },
  },
  refunds: {
    where: { channel: 'BALANCE', status: 'SUCCESS' },
    select: { amount: true },
  },
  dispatches: {
    orderBy: { round: 'asc' },
    select: {
      assignedAt: true,
      acceptedAllAt: true,
      completedAt: true,
      archivedAt: true,
      // Archived participants are inactive even though they served the order.
      participants: {
        where: {
          rejectedAt: null,
          OR: [{ acceptedAt: { not: null } }, { isActive: true }],
        },
        select: { userId: true },
      },
    },
  },
} satisfies Prisma.OrderSelect;
type Order = Prisma.OrderGetPayload<{ select: typeof select }>;
const walletSelect = {
  id: true,
  userId: true,
  orderId: true,
  sourceId: true,
  sourceType: true,
  bizType: true,
  amount: true,
  status: true,
  direction: true,
  createdAt: true,
} as const;
type Entry = Prisma.WalletTransactionGetPayload<{
  select: typeof walletSelect;
}>;
const fen = (n: unknown) => Math.round(Number(n || 0) * 100);
const time = (at?: Date) =>
  at && new Date(+at + 28800000).toISOString().slice(0, 19).replace('T', ' ');
const windowMs = 10 * 60000;
const earnings = new Set([
  'SETTLEMENT_EARNING',
  'SETTLEMENT_EARNING_BASE',
  'SETTLEMENT_EARNING_CARRY',
  'SETTLEMENT_BOMB_LOSS',
]);
export function storedReport(day: string, orders: Order[], entries: Entry[]) {
  const byOrder = new Map<number, Entry[]>();
  for (const e of entries) {
    if (e.status === 'REVERSED') continue;
    const id = e.sourceType === 'ORDER_REFUND' ? e.sourceId : e.orderId;
    if (!byOrder.has(id)) byOrder.set(id, []);
    byOrder.get(id).push(e);
  }
  const rows = orders
    .map((o) => {
      const ledger = byOrder.get(o.id) || [];
      const reservation = o.memberBalanceReservation;
      const payments = o.payments.filter((p) => p.channel === 'BALANCE');
      const paid = payments.reduce((n, p) => n + fen(p.amount), 0);
      const expected = reservation ? fen(reservation.capturedAmount) : paid;
      const refunds = o.refunds.reduce((n, r) => n + fen(r.amount), 0);
      const consumed = ledger.filter(
        (e) =>
          e.sourceType === 'ORDER_PAYMENT_BALANCE' ||
          e.bizType === 'MEMBER_ORDER_CONSUME',
      );
      const returned = ledger.filter((e) => e.sourceType === 'ORDER_REFUND');
      const debit = consumed.reduce(
        (n, e) => n + (e.direction === 'OUT' ? 1 : -1) * fen(e.amount),
        0,
      );
      const credit = returned.reduce(
        (n, e) => n + (e.direction === 'IN' ? 1 : -1) * fen(e.amount),
        0,
      );
      const service = ledger
        .filter((e) => earnings.has(e.bizType))
        .reduce(
          (n, e) => n + (e.direction === 'IN' ? 1 : -1) * fen(e.amount),
          0,
        );
      const issues: string[] = [];
      const status = reservation?.status || o.balanceReservationStatus;
      const held = status === 'HELD',
        released = status === 'RELEASED';
      if (held) issues.push('余额预占中，尚未结算');
      if (
        fen(o.balancePendingSupplementAmount) > 0 ||
        status === 'SUPPLEMENT_PENDING'
      )
        issues.push('尚有储值补款待收');
      if (o.payments.some((p) => p.channel !== 'BALANCE'))
        issues.push('同时存在其他支付渠道，需人工拆分核实');
      if (
        (reservation &&
          (expected !== fen(o.balanceCapturedAmount) || expected !== paid)) ||
        (!held && !released && expected !== fen(o.paidAmount))
      )
        issues.push('订单、实扣或成功支付金额不一致');
      if (
        !o.customerUserId ||
        (reservation && reservation.userId !== o.customerUserId) ||
        [...consumed, ...returned].some((e) => e.userId !== o.customerUserId)
      )
        issues.push('核实会员钱包归属');
      if (
        debit !== expected ||
        payments.some(
          (p) =>
            fen(p.amount) !==
            consumed
              .filter((e) => e.sourceId === p.id)
              .reduce((n, e) => n + fen(e.amount), 0),
        )
      )
        issues.push('实扣与会员钱包支出不符');
      if (
        credit !== refunds ||
        credit > debit ||
        (!released && o.status === 'REFUNDED' && debit !== credit)
      )
        issues.push('储值退款与钱包退回不符');
      if ((released || held) && (paid || debit))
        issues.push('预占未结算或已释放，仍有扣款');
      if (!held && debit === credit && service > 0)
        issues.push('会员净扣为零，仍有服务者收益');
      const first = o.dispatches[0];
      const end = first?.completedAt || first?.archivedAt;
      const seconds =
        first?.acceptedAllAt && end
          ? Math.floor((+end - +first.acceptedAllAt) / 1000)
          : null;
      const at = first?.assignedAt || o.openedAt;
      const team = first?.participants
        .map((p) => p.userId)
        .sort((a, b) => a - b)
        .join(',');
      const key =
        o.customerUserId && team && debit > credit && o.dispatches.length === 1
          ? [o.customerUserId, o.projectId, team, debit - credit].join(':')
          : null;
      return {
        key,
        at,
        game: o.customerGameId?.trim(),
        id: o.id,
        serial: o.autoSerial,
        project: (o.projectSnapshot as { name?: string })?.name,
        staff: o.dispatcher?.name,
        opened: time(o.openedAt),
        assigned: time(at),
        seconds,
        rounds: o.dispatches.length,
        captured: time(reservation?.capturedAt || o.paymentTime),
        reserved: fen(reservation?.reservedAmount),
        released: fen(reservation?.releasedAmount),
        pending: fen(o.balancePendingSupplementAmount),
        expected,
        paid,
        refunds,
        debit,
        credit,
        service,
        net: debit - credit,
        gap: debit - credit - (expected - refunds),
        issues,
        state: held
          ? '预占中'
          : released
            ? '已释放'
            : o.status === 'REFUNDED'
              ? '已退单'
              : status === 'SUPPLEMENT_PENDING'
                ? '待补收'
                : '储值消费',
        entries: [...consumed, ...returned].map((e) => ({
          id: e.id,
          time: time(e.createdAt),
          cents: (e.direction === 'IN' ? 1 : -1) * fen(e.amount),
        })),
      };
    })
    .sort((a, b) => +a.at - +b.at);
  const expose = ({ key, at, game, ...row }: (typeof rows)[number]) => row;
  const groups: {
    orders: ReturnType<typeof expose>[];
    risk: number;
    serviceRisk: number;
    token: string;
  }[] = [];
  const claimed = new Set<number>();
  for (const r of rows) {
    if (
      !r.key ||
      claimed.has(r.id) ||
      r.seconds == null ||
      r.seconds < 0 ||
      r.seconds > 60
    )
      continue;
    const group = rows.filter(
      (x) =>
        x.key === r.key &&
        !claimed.has(x.id) &&
        +x.at >= +r.at &&
        +x.at - +r.at <= windowMs &&
        !(x.game && r.game && x.game !== r.game),
    );
    if (group.length < 2) continue;
    group.forEach((x) => claimed.add(x.id));
    if (!group.some((x) => x.opened.startsWith(day))) continue;
    const early = group
      .slice(0, -1)
      .filter((x) => x.seconds != null && x.seconds >= 0 && x.seconds <= 60);
    groups.push({
      orders: group.map(expose),
      token: createHash('sha256')
        .update(
          JSON.stringify(
            group.map((x) => {
              const o = orders.find((o) => o.id === x.id);
              return [x, o.updatedAt, o.status, byOrder.get(x.id)];
            }),
          ),
        )
        .digest('hex'),
      risk: early.reduce((a, x) => a + x.net, 0),
      serviceRisk: early.reduce((a, x) => a + x.service, 0),
    });
  }
  const items = rows.filter((x) => x.opened.startsWith(day)).map(expose);
  return { day, items, groups };
}

export async function readStored(tx: Prisma.TransactionClient, day: string) {
  const { startAt, endAt } = receiptRange({ startDate: day, endDate: day });
  const orders = await tx.order.findMany({
    where: {
      ...storedWhere,
      isTestPayment: false,
      openedAt: {
        gte: new Date(+startAt - windowMs),
        lt: new Date(+endAt + windowMs),
      },
    },
    select,
  });
  const ids = orders.map((o) => o.id);
  const entries = ids.length
    ? await tx.walletTransaction.findMany({
        where: {
          OR: [
            { orderId: { in: ids } },
            { sourceType: 'ORDER_REFUND', sourceId: { in: ids } },
          ],
        },
        select: walletSelect,
        orderBy: { id: 'asc' },
      })
    : [];
  return storedReport(day, orders, entries);
}

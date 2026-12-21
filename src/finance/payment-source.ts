import type { Prisma } from '@prisma/client';

// A member can pay externally. Only payment/reservation evidence identifies stored funds.
export const storedWhere = {
  OR: [
    // Keep NOT storedWhere true for legacy cash orders where the mode is NULL.
    {
      AND: [
        { balanceSettlementMode: { not: null } },
        { balanceSettlementMode: 'RESERVE_CAPTURE' },
      ],
    },
    { balanceReservationStatus: { not: null } },
    { balanceReservedAmount: { gt: 0 } },
    { balanceCapturedAmount: { gt: 0 } },
    { balancePendingSupplementAmount: { gt: 0 } },
    { memberBalanceReservation: { isNot: null } },
    {
      payments: {
        some: { channel: 'BALANCE', status: 'SUCCESS', isTestPayment: false },
      },
    },
  ],
} satisfies Prisma.OrderWhereInput;

export const storedFields = {
  balanceSettlementMode: true,
  balanceReservationStatus: true,
  balanceReservedAmount: true,
  balanceCapturedAmount: true,
  balancePendingSupplementAmount: true,
  memberBalanceReservation: { select: { id: true } },
  payments: {
    where: { channel: 'BALANCE', status: 'SUCCESS', isTestPayment: false },
    select: { channel: true, status: true, isTestPayment: true },
  },
} satisfies Prisma.OrderSelect;

type Evidence = Partial<
  Prisma.OrderGetPayload<{ select: typeof storedFields }>
>;
export function isStored(o?: Evidence) {
  return (
    !!o &&
    (o.balanceSettlementMode === 'RESERVE_CAPTURE' ||
      !!o.balanceReservationStatus ||
      !!o.memberBalanceReservation ||
      [
        o.balanceReservedAmount,
        o.balanceCapturedAmount,
        o.balancePendingSupplementAmount,
      ].some((n) => Number(n) > 0) ||
      !!o.payments?.some(
        (p) =>
          p.channel === 'BALANCE' && p.status === 'SUCCESS' && !p.isTestPayment,
      ))
  );
}

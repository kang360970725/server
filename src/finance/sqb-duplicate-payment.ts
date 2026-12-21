import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

export const manualChannels = new Set([
  'MANUAL_CONFIRMED',
  'MANUAL_SHOUQIANBA',
  'MANUAL',
]);

export const paymentEvidence = {
  memberBalanceReservation: { select: { id: true } },
  payments: {
    select: {
      id: true,
      status: true,
      channel: true,
      amount: true,
      currency: true,
      isTestPayment: true,
      transactionId: true,
      providerSn: true,
      clientSn: true,
      prepayId: true,
    },
  },
} as const;
export const duplicatePaymentFields = {
  ...paymentEvidence,
  customerUserId: true,
  isTestPayment: true,
  latestPaymentId: true,
  balanceSettlementMode: true,
  balanceReservationStatus: true,
  balanceReservedAmount: true,
  balanceCapturedAmount: true,
  balancePendingSupplementAmount: true,
} as const;

// A customer link identifies a person, not the source of the funds.
// Legacy orders without a payment record are allowed only if unlinked.
export function requireManualPayment(
  order: Prisma.OrderGetPayload<{
    select: typeof duplicatePaymentFields & { autoSerial: true };
  }>,
) {
  const fail = (reason: string) => {
    throw new ConflictException(order.autoSerial + ' ' + reason);
  };
  if (
    order.balanceSettlementMode === 'RESERVE_CAPTURE' ||
    order.balanceReservationStatus ||
    order.memberBalanceReservation ||
    [
      order.balanceReservedAmount,
      order.balanceCapturedAmount,
      order.balancePendingSupplementAmount,
    ].some((amount) => Number(amount ?? 0) !== 0) ||
    order.payments.some((p) => p.channel.includes('BALANCE'))
  ) {
    fail('涉及会员储值支付或余额预占，不能按人工收款冲减');
  }
  const [payment] = order.payments;
  if (
    order.isTestPayment ||
    order.payments.length > 1 ||
    (payment &&
      (payment.id !== order.latestPaymentId ||
        payment.status !== 'SUCCESS' ||
        !manualChannels.has(payment.channel) ||
        payment.isTestPayment ||
        payment.currency !== 'CNY' ||
        !(Number(payment.amount) > 0) ||
        payment.transactionId ||
        payment.providerSn ||
        payment.clientSn ||
        payment.prepayId))
  ) {
    fail('支付记录不符合单笔人工收款条件，请核实支付渠道和状态');
  }
  if (!payment && (order.latestPaymentId || order.customerUserId))
    fail('缺少可验证的人工收款记录，不能合并退单');
}

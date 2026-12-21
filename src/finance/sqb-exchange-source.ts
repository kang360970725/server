import { storedWhere } from './payment-source';
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { receiptRange, shanghaiReceiptDay } from './receipt-reconciliation';
import type { Receipt } from './sqb-match';

// Customer fields are for comparing orders on the server only. Neither the
// source object nor the original refund remarks belong in a response or log.
export type ExchangeSource = {
  refund: Receipt & { exchangeVersion: string };
  customerGameId?: string;
  customerUserId?: number;
  originalIdentifier?: string;
  state: 'SUCCESS' | 'MANUAL_REQUIRED';
  channel: string;
  paymentDay?: string;
  block?: string;
  hint?: string;
  negativeRefs?: Set<string>;
};
type Reader = Pick<
  Prisma.TransactionClient,
  'orderRefund' | 'sqbStatementLine'
>;

const manual = new Set(['MANUAL_CONFIRMED', 'MANUAL_SHOUQIANBA', 'MANUAL']);
const paymentSelect = {
  channel: true,
  status: true,
  orderId: true,
  isTestPayment: true,
  paidAt: true,
  paymentNo: true,
  providerSn: true,
  transactionId: true,
  clientSn: true,
} as const;
const select = {
  id: true,
  orderId: true,
  refundNo: true,
  channel: true,
  status: true,
  amount: true,
  currency: true,
  refundType: true,
  reason: true,
  externalRefundId: true,
  raw: true,
  refundedAt: true,
  createdAt: true,
  updatedAt: true,
  payment: { select: paymentSelect },
  order: {
    select: {
      id: true,
      autoSerial: true,
      customerGameId: true,
      customerUserId: true,
      customerOriginalIdentifier: true,
      status: true,
      isGifted: true,
      isPaid: true,
      paidAmount: true,
      paymentTime: true,
      isTestPayment: true,
      latestPayment: { select: paymentSelect },
      dispatcher: { select: { name: true } },
      refunds: {
        where: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } },
        select: { id: true },
      },
    },
  },
} satisfies Prisma.OrderRefundSelect;
type Refund = Prisma.OrderRefundGetPayload<{ select: typeof select }>;
const cents = (value: unknown) => Math.round(Number(value) * 100);

function describe(
  r: Refund,
  negativeCents: Set<number>,
  negativeRefs: Set<string>,
): ExchangeSource {
  const o = r.order;
  const payment = r.payment || o.latestPayment;
  const amount = cents(r.amount);
  const at = r.refundedAt || r.createdAt;
  const raw =
    r.raw && typeof r.raw === 'object' && !Array.isArray(r.raw) ? r.raw : {};
  const remarks = [r.reason, raw.manualRefundConfirmationRemark]
    .filter((s) => typeof s === 'string')
    .join(' ');
  // Free text provides a hint only. Negated statements such as “未退回客户”
  // are not proof of a payout. A separate affirmative payout takes priority.
  const transfer = /换单|改单|存单|换项目|抵扣|抵用|转抵|抵新单|转新单|补差/.test(
    remarks.replace(
      /(?:未|不|取消)(?:换单|改单|存单|换项目|抵扣|抵用|转抵|抵新单|转新单|补差)/g,
      '',
    ),
  );
  const returned =
    /已(?:经)?(?:原路|线下|微信|支付宝|实际)?(?:退款|退回|退给|退至|退还|转账)|退(?:回|给|还|至)(?:了)?(?:客户|用户|老板|顾客|买家|原账户)|退款(?:已)?(?:成功|完成|到账)|(?:微信|支付宝|银行)转账|原路退回/.test(
      remarks.replace(
        /(?:未|没有|无需|不)(?:实际|原路|线下|微信|支付宝|银行)?(?:退回|退给|退还|退款|转账)/g,
        '',
      ),
    );
  const refs = [r.refundNo, r.externalRefundId].filter(Boolean);
  const sourceChannel = String(
    raw.originalPaymentChannel || payment?.channel || '',
  );
  const orderRefs = [
    ...refs,
    payment?.paymentNo,
    payment?.clientSn,
    payment?.transactionId,
    payment?.providerSn,
  ];
  let block: string | undefined;
  if (
    r.externalRefundId ||
    ['SHOUQIANBA_WAP', 'BALANCE', 'WECHAT', 'MINIAPP_WECHAT'].includes(
      r.channel,
    )
  ) {
    block = '已有外部退款记录或原路退款，不能抵用';
  } else if (returned) {
    block = '原单备注显示款项已退回，请核实退款凭证';
  } else if (
    negativeCents.has(-amount) ||
    orderRefs.some((ref) => ref && negativeRefs.has(ref))
  ) {
    block = '收钱吧已有同额或关联退款流水，请核实是否已实际退回';
  } else if (
    !o.isPaid ||
    o.isGifted ||
    o.isTestPayment ||
    o.status !== 'REFUNDED' ||
    !(o.paymentTime || payment?.paidAt) ||
    o.id !== r.orderId ||
    r.currency !== 'CNY' ||
    amount <= 0 ||
    cents(o.paidAmount) !== amount ||
    r.refundType !== 'FULL' ||
    o.refunds.some((other) => other.id !== r.id)
  ) {
    block = '原单实收、全额退单或退款记录不一致，不能抵用';
  } else if (
    (!manual.has(r.channel) && r.channel !== 'MANUAL_OFFLINE') ||
    (r.channel === 'MANUAL_OFFLINE' && !manual.has(sourceChannel)) ||
    (payment &&
      (payment.status !== 'SUCCESS' ||
        payment.isTestPayment ||
        payment.orderId !== o.id ||
        !manual.has(payment.channel)))
  ) {
    block = '原收款渠道不明确或非人工收款，不能抵用';
  } else if (
    (r.status === 'SUCCESS' || raw.manualOfflineRefundCompleted) &&
    !transfer
  ) {
    block = '已登记完成退款，缺少换单抵用说明';
  }
  const hint = transfer
    ? '原单备注有换单或抵用线索，请核对凭证'
    : r.status === 'MANUAL_REQUIRED'
      ? '原单待人工退款，请核实是否改为抵用'
      : undefined;
  const exchangeVersion = createHash('sha256')
    .update(
      JSON.stringify([
        r.id,
        r.updatedAt,
        r.status,
        r.channel,
        amount,
        at,
        r.refundNo,
        o.id,
        o.autoSerial,
        o.customerGameId,
        o.customerUserId,
        o.customerOriginalIdentifier,
        o.paymentTime,
        payment?.paymentNo,
        sourceChannel,
        block,
        hint,
      ]),
    )
    .digest('hex');
  return {
    negativeRefs,
    paymentDay:
      o.paymentTime || payment?.paidAt
        ? shanghaiReceiptDay(o.paymentTime || payment.paidAt)
        : undefined,
    state: r.status as ExchangeSource['state'],
    channel: r.channel,
    customerGameId: o.customerGameId?.trim() || undefined,
    customerUserId: o.customerUserId || undefined,
    originalIdentifier: o.customerOriginalIdentifier?.trim() || undefined,
    block,
    hint,
    refund: {
      id: 'REFUND:' + r.id,
      kind: 'REFUND',
      orderId: o.id,
      serial: o.autoSerial,
      time: new Date(+at + 28800000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' '),
      cents: -amount,
      staff: o.dispatcher?.name || '未指定',
      refs,
      refundStatus: r.status,
      orderStatus: o.status,
      exchangeVersion,
    },
  };
}

async function load(db: Reader, day: string, id?: number | { in: number[] }) {
  const { startAt, endAt } = receiptRange({ startDate: day, endDate: day });
  const since = new Date(+startAt - 90 * 86400000);
  const window = { gte: since, lt: endAt };
  const refunds = await db.orderRefund.findMany({
    where: {
      id,
      channel: { notIn: ['SQB_DUPLICATE_VOID', 'BALANCE'] },
      order: { NOT: storedWhere },
      status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] },
      OR: [{ refundedAt: window }, { refundedAt: null, createdAt: window }],
    },
    select,
    orderBy: { id: 'asc' },
  });
  if (!refunds.length) return [];
  // Include delayed partial reversals even after a replacement is reviewed.
  // A same-amount refund belonging to an unrelated day is not evidence.
  const first = refunds.reduce(
    (t, r) => Math.min(t, +(r.order.paymentTime || r.payment?.paidAt || since)),
    +startAt - 86400000,
  );
  const lines = await db.sqbStatementLine.findMany({
    where: {
      day: { gte: shanghaiReceiptDay(new Date(first)) },
      cents: { lt: 0 },
    },
    select: { day: true, cents: true, refs: true },
  });
  const amounts = new Map<string, Set<number>>();
  for (const l of lines) {
    if (!amounts.has(l.day)) amounts.set(l.day, new Set());
    amounts.get(l.day).add(l.cents);
  }
  const refs = new Set(
    lines.flatMap((l) =>
      Array.isArray(l.refs)
        ? l.refs.filter((v): v is string => typeof v === 'string')
        : [],
    ),
  );
  return refunds.map((r) => {
    const at = r.refundedAt || r.createdAt;
    const dates = new Set([
      day,
      shanghaiReceiptDay(new Date(+startAt - 86400000)),
      shanghaiReceiptDay(at),
      shanghaiReceiptDay(r.order.paymentTime || r.payment?.paidAt || at),
    ]);
    const values = new Set<number>();
    for (const date of dates)
      if (amounts.get(date)?.has(-cents(r.amount)))
        values.add(-cents(r.amount));
    return describe(r, values, refs);
  });
}

export function exchangeSources(
  db: Reader,
  day: string,
  refundIds?: string[],
): Promise<ExchangeSource[]> {
  return load(
    db,
    day,
    refundIds
      ? { in: refundIds.map((id) => Number(id.slice('REFUND:'.length))) }
      : undefined,
  );
}

// Run inside the same serializable transaction as the unique REFUND claim.
// Keep claimed records in the read-only loader so historical groups can age out.
export async function verifyExchangeSource(
  tx: Prisma.TransactionClient,
  day: string,
  refund: Receipt,
): Promise<ExchangeSource> {
  const match = /^REFUND:([1-9]\d*)$/.exec(refund.id);
  if (!match || refund.kind !== 'REFUND' || !Number.isSafeInteger(+match[1]))
    throw new ConflictException('原退款记录无效，请重新核查');
  const [source] = await load(tx, day, +match[1]);
  if (source?.block) throw new ConflictException(source.block);
  if (
    !source ||
    source.refund.id !== refund.id ||
    source.refund.orderId !== refund.orderId ||
    source.refund.cents !== refund.cents ||
    source.refund.time !== refund.time ||
    source.refund.exchangeVersion !==
      (refund as ExchangeSource['refund']).exchangeVersion
  )
    throw new ConflictException('原单、退款状态或客户信息已变化，请重新核查');
  const claimed = await tx.sqbReview.findFirst({
    where: { receiptId: refund.id },
    select: { id: true },
  });
  if (claimed) throw new ConflictException('原退款已被核验，不能重复抵用');
  return source;
}

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { OrdersService } from '../orders/orders.service';
import {
  duplicatePaymentFields,
  manualChannels as manual,
  requireManualPayment,
} from './sqb-duplicate-payment';
import { verifyMergeOrders } from './sqb-combine';
import { identity, type Row } from './sqb-follow';

type Db = Prisma.TransactionClient;
export type Reviewer = {
  userId: number;
  permissions?: string[];
  userType?: string;
  roleName?: string;
};
export function canCorrect(user?: Reviewer) {
  return (
    !!user?.userId &&
    ([user.userType, user.roleName].some(
      (v) => v?.trim().toUpperCase() === 'SUPER_ADMIN',
    ) ||
      (Array.isArray(user.permissions) &&
        ['finance:expense:manage', 'orders:detail:refund:button'].every((p) =>
          user.permissions.includes(p),
        )))
  );
}
export function requireReviewer(user: Reviewer) {
  if (!canCorrect(user))
    throw new ForbiddenException('需要同时拥有财务管理和订单退款权限');
}
export type Case = {
  day: string;
  caseId: string;
  version: number;
  peerId?: string;
};
export type Correction = Case & {
  token: string;
  receiptId: string;
  note: string;
  confirmed: boolean;
  evidenceConfirmed?: boolean;
};
const cents = (n: unknown) => Math.round(Number(n) * 100);

// Rebuild the two choices from saved evidence. Never accept an amount, order
// number or replacement bill supplied by the browser.
export async function duplicatePair(db: Db, rows: Row[], input: Case) {
  const { day, caseId, version } = input;
  const source = rows.find((r) => identity(day, r) === caseId);
  if (
    !source ||
    source.status !== 'systemOnly' ||
    source.decision ||
    source.bill ||
    !source.receipt?.orderId ||
    source.receipt.cents <= 0 ||
    !['INITIAL', 'SUPPLEMENT'].includes(source.receipt.kind)
  )
    return;
  const amount = source.receipt.cents;
  const equal = rows.filter(
    (r) => r.receipt?.orderId && r.receipt.cents === amount,
  );
  const orders = await db.order.findMany({
    where: { id: { in: equal.map((r) => r.receipt.orderId) } },
    select: {
      id: true,
      autoSerial: true,
      createdAt: true,
      updatedAt: true,
      projectId: true,
      customerGameId: true,
      ...duplicatePaymentFields,
      isGifted: true,
      isPaid: true,
      orderSource: true,
      status: true,
      paidAmount: true,
      projectSnapshot: true,
      project: { select: { billingMode: true } },
      refunds: { select: { id: true } },
    },
  });
  const byId = new Map(orders.map((o) => [o.id, o]));
  const game = byId.get(source.receipt.orderId)?.customerGameId?.trim();
  if (!/^\d{5,32}$/.test(game || '') || /^0+$/.test(game)) return;
  const same = equal.filter(
    (r) => byId.get(r.receipt.orderId)?.customerGameId?.trim() === game,
  );
  const peers = same.filter(
    (r) => r !== source && r.receipt.orderId !== source.receipt.orderId,
  );
  if (!peers.length) return;
  const other = input.peerId
    ? peers.find((r) => r.receipt.id === input.peerId)
    : peers.length === 1
      ? peers[0]
      : undefined;
  if (!other)
    throw new ConflictException(
      '有多笔同额记录，请从排查分析中选择对应的两张订单',
    );
  if (
    other.decision ||
    !['offset', 'ambiguous', 'systemOnly'].includes(other.status)
  )
    throw new ConflictException('关联订单已有核验或独立付款依据，不能合并退单');
  const selected = [source, other];
  const free = rows.filter(
    (r) => r.bill?.cents === amount && !r.receipt && !r.decision,
  );
  const bill =
    other.bill ||
    (free.length === 1 &&
    free[0].status === 'billOnly' &&
    !free[0].candidates?.length
      ? free[0].bill
      : undefined);
  if (
    !bill?.refs?.[0] ||
    bill.day !== day ||
    bill.cents !== amount ||
    rows.some(
      (r) =>
        r.bill &&
        r.bill !== bill &&
        (r.bill.refs.some((ref) => bill.refs.includes(ref)) ||
          (r.bill.cents === amount && !r.receipt && !r.decision)),
    )
  )
    throw new ConflictException(
      '未找到唯一可用的同额收款流水，请先核实付款凭证和其他候选',
    );
  if (
    (other.status === 'ambiguous' || !other.bill) &&
    rows.some(
      (r) =>
        !selected.includes(r) &&
        r.receipt?.cents === amount &&
        !r.decision &&
        ['systemOnly', 'ambiguous'].includes(r.status),
    )
  )
    throw new ConflictException(
      '这笔流水还有其他同额订单待核查，请先排除其他候选',
    );
  const pair = selected
    .map((r) => ({ receipt: r.receipt, order: byId.get(r.receipt.orderId) }))
    .sort(
      (a, b) =>
        +a.order.createdAt - +b.order.createdAt || a.order.id - b.order.id,
    );
  if (
    pair[0].order.customerUserId &&
    pair[1].order.customerUserId &&
    pair[0].order.customerUserId !== pair[1].order.customerUserId
  )
    throw new ConflictException('两单关联了不同会员，请先核实客户身份');
  const supplements = pair.filter((p) => p.receipt.kind === 'SUPPLEMENT');
  const crossProject = pair[0].order.projectId !== pair[1].order.projectId;
  if (supplements.length > 1 || (crossProject && !supplements.length))
    throw new ConflictException(
      '仅支持同项目的两笔首款，或一笔小时单补款和一笔独立派单',
    );
  const warning = [
    crossProject && '两单项目不同，请确认后派订单就是原小时单的超时部分。',
    other.status === 'ambiguous' && '时间匹配有歧义，请核实唯一付款凭证。',
    !other.bill && '付款时间未能自动匹配，请核实收款人及对应订单。',
  ]
    .filter(Boolean)
    .join('');
  const snapshots = await db.orderReceipt.findMany({
    where: { orderId: { in: pair.map((p) => p.order.id) } },
  });
  for (const { receipt: r, order: o } of pair) {
    requireManualPayment(o);
    if (
      !r.time.startsWith(day) ||
      r.serial !== o.autoSerial ||
      r.refs.some((ref) => bill.refs.includes(ref)) ||
      !o.isPaid ||
      o.isGifted ||
      o.refunds.length ||
      (o.orderSource &&
        o.orderSource !== 'CUSTOMER_SERVICE_MANUAL' &&
        (!o.payments.length ||
          [
            'MINIAPP_SELF_SERVICE',
            'TUTU_PLATFORM',
            'THIRD_PARTY_TRANSFER',
            'OFFICIAL_ACCOUNT',
            'STORE_PENDING_SETTLEMENT',
            'LIVE_LUCKY_BAG_GIFT',
          ].includes(o.orderSource))) ||
      !['COMPLETED', 'ARCHIVED', 'REVIEWED'].includes(o.status)
    )
      throw new ConflictException(
        o.autoSerial +
          (o.refunds.length
            ? ' 已有退款记录，不能重复处理'
            : !['COMPLETED', 'ARCHIVED', 'REVIEWED'].includes(o.status)
              ? ' 尚未完成或处于售后，暂不能冲减'
              : ' 的收款渠道或状态不符合人工退单条件，请检查是否为普通人工订单'),
      );
    const parts = snapshots.filter((s) => s.orderId === o.id);
    // Hourly extensions can leave the original payment at the initial amount.
    const initial = parts.find((s) => s.kind === 'INITIAL');
    if (
      o.payments.length &&
      ![cents(o.paidAmount), cents(initial?.amount)].includes(
        cents(o.payments[0].amount),
      )
    )
      throw new ConflictException(
        o.autoSerial + ' 人工收款金额与首款或实收不一致',
      );
    if (
      parts.some((s) => !manual.has(s.channel) || cents(s.amount) <= 0) ||
      (parts.length &&
        (parts.reduce((n, s) => n + cents(s.amount), 0) !==
          cents(o.paidAmount) ||
          !parts.some((s) => s.receiptKey === r.id && s.kind === r.kind)))
    )
      throw new ConflictException(
        o.autoSerial + ' 收款快照与订单实收不一致，请核实首款和补款',
      );
    if (r.kind === 'SUPPLEMENT') {
      if (
        cents(o.paidAmount) <= amount ||
        !parts.some((s) => s.kind === 'INITIAL') ||
        ((o.projectSnapshot as { billingMode?: string })?.billingMode ||
          o.project?.billingMode) !== 'HOURLY'
      )
        throw new ConflictException(
          o.autoSerial + ' 缺少有效的小时单首款或补款凭证',
        );
    } else if (
      r.kind !== 'INITIAL' ||
      cents(o.paidAmount) !== amount ||
      parts.length > 1
    )
      throw new ConflictException(
        o.autoSerial + ' 无法按此金额退整单，请核实实收和补款',
      );
  }
  // Check both orders, including the one whose receipt would be retained.
  const paymentIds = pair.flatMap(({ order }) =>
    order.payments.map((p) => p.id),
  );
  if (
    (await db.walletTransaction.findFirst({
      where: {
        orderId: { in: pair.map(({ order }) => order.id) },
        sourceType: 'ORDER_PAYMENT_BALANCE',
      },
      select: { id: true },
    })) ||
    (paymentIds.length &&
      (await db.memberBalanceLotUsage.findFirst({
        where: { sourceType: 'ORDER_PAYMENT', sourceId: { in: paymentIds } },
        select: { id: true },
      })))
  )
    throw new ConflictException('关联订单存在储值扣款记录，不能按人工收款冲减');
  const caseIds = [
    ...selected.map((r) => identity(day, r)),
    day + ':B:' + bill.key,
  ];
  const events = await db.sqbFollowUp.findMany({
    where: {
      OR: [
        { caseId: { in: caseIds } },
        { action: 'reported', paidDay: day, reference: { in: bill.refs } },
      ],
    },
    select: { caseId: true, version: true, action: true },
    orderBy: { version: 'desc' },
  });
  if (
    events.some((e) => e.action !== 'investigate') ||
    (events.find((e) => e.caseId === caseId)?.version || 0) !== version
  )
    throw new ConflictException('已登记补收或跟进版本发生变化，请刷新核查');
  await verifyMergeOrders(
    db,
    pair.map((p) => p.receipt),
  );
  const options = pair.map(({ receipt: r, order: o }) => ({
    ...r,
    project: (o.projectSnapshot as { name?: string })?.name,
    memberLinked: !!o.customerUserId,
    remaining: cents(o.paidAmount) - amount,
    createdAt: o.createdAt.toISOString(),
  }));
  const token = createHash('sha256')
    .update(
      JSON.stringify([
        day,
        caseId,
        version,
        options,
        pair.map((p) => [
          p.order.updatedAt,
          p.order.projectId,
          p.order.customerGameId,
          p.order.customerUserId,
          p.order.payments,
        ]),
        other.receipt.id,
        other.status,
        warning,
        bill.key,
        bill.refs,
        bill.time,
        events,
      ]),
    )
    .digest('hex');
  return { token, bill, options, source, warning };
}

export async function correctPair(
  tx: Db,
  orders: OrdersService,
  user: Reviewer,
  input: Correction,
  rows: Row[],
) {
  requireReviewer(user);
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (!note || note.length > 60 || input.confirmed !== true || !input.receiptId)
    throw new BadRequestException(
      '请选中一笔重复记录，填写原因并确认仅内部退单',
    );
  const pair = await duplicatePair(tx, rows, input);
  if (!pair || pair.token !== input.token)
    throw new ConflictException('匹配依据或跟进记录已变化，请重新核查');
  if (pair.warning && input.evidenceConfirmed !== true)
    throw new BadRequestException('请确认两单为同一次服务并核对唯一付款流水');
  const { bill, options, source } = pair;
  const target = options.find((r) => r.id === input.receiptId);
  if (!target) throw new BadRequestException('只能退本组中的一笔同额记录');
  const keep = options.find((r) => r !== target);
  const { day, caseId, version } = input;
  const operatorId = user.userId,
    partial = target.kind === 'SUPPLEMENT';
  const refundNo = 'SQBVOID-' + pair.token.slice(0, 32);
  const reason =
    '重复派单·' +
    (partial ? '撤补款' : '退整单') +
    ' ¥' +
    (target.cents / 100).toFixed(2) +
    ' ' +
    target.serial +
    '，保留 ' +
    keep.serial +
    '，不外退。' +
    note;
  if (reason.length > 128)
    throw new BadRequestException('订单号较长，请缩短退款原因');
  const members: Row[] = [
    { receipt: keep, bill, status: 'reviewed' },
    { receipt: target, status: 'changed' },
  ];
  await tx.sqbReview.createMany({
    data: members.map((m) => ({
      day,
      receiptId: m.receipt.id,
      lineKey: m.bill?.key || null,
      operatorId,
      reason: '组合核验 ' + reason,
    })),
  });
  await orders.correctDuplicateReceiptTx(tx, {
    orderId: target.orderId,
    keepOrderId: keep.orderId,
    operatorId,
    cents: target.cents,
    day,
    receiptId: target.id,
    keepReceiptId: keep.id,
    lineKey: bill.key,
    reference: bill.refs[0],
    reason,
    partial,
    refundNo,
    paidAt: new Date(target.time.replace(' ', 'T') + '+08:00'),
  });
  await tx.sqbFollowUp.create({
    data: {
      caseId,
      day,
      version: version + 1,
      action: 'duplicate_void',
      note: reason,
      operatorId,
      reference: bill.refs[0],
      snapshot: JSON.parse(JSON.stringify({ ...source, refundNo })),
    },
  });
  await tx.sqbFollowUp.create({
    data: {
      caseId: 'bundle:' + refundNo,
      day,
      version: 1,
      action: 'bundle',
      note: reason,
      operatorId,
      snapshot: JSON.parse(
        JSON.stringify({
          members,
          kind: 'duplicateVoid',
          refundNo,
          warning: pair.warning,
          evidenceConfirmed: input.evidenceConfirmed === true,
        }),
      ),
    },
  });
  return { success: true, refundNo };
}

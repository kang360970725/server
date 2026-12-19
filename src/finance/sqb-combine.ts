import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { Row } from './sqb-follow';
import type { Receipt } from './sqb-match';

// Only accept identifiers from the browser. Derive amounts, ownership and
// transaction references from the current saved reconciliation, not the client.
export function manualCombine(
  day: string,
  rows: Row[],
  receiptIds: string[],
  lineKey: string,
) {
  if (
    !Array.isArray(receiptIds) ||
    receiptIds.length < 2 ||
    receiptIds.length > 50 ||
    !receiptIds.every((id) => typeof id === 'string' && !!id.trim()) ||
    new Set(receiptIds).size !== receiptIds.length ||
    typeof lineKey !== 'string' ||
    !lineKey.trim()
  )
    throw new BadRequestException('请选择 2 至 50 笔不同的订单收款及一笔流水');
  const selected = new Set(receiptIds);
  const orders = rows
    .filter(
      (r) =>
        r.status === 'systemOnly' &&
        !r.decision &&
        !r.bill &&
        r.receipt?.orderId &&
        selected.has(r.receipt.id) &&
        r.receipt.time.startsWith(day) &&
        r.receipt.cents > 0 &&
        ['INITIAL', 'SUPPLEMENT'].includes(r.receipt.kind),
    )
    .map((r) => r.receipt)
    .sort((a, b) => a.id.localeCompare(b.id));
  const bill = rows.find(
    (r) =>
      r.status === 'billOnly' &&
      !r.decision &&
      !r.receipt &&
      !r.candidates?.length &&
      r.bill?.day === day &&
      r.bill.key === lineKey &&
      r.bill.cents > 0,
  )?.bill;
  if (
    !bill ||
    orders.length !== selected.size ||
    new Set(orders.map((r) => r.id)).size !== selected.size
  )
    throw new ConflictException('订单或流水已变化、已被占用，请刷新后重新选择');
  if (new Set(orders.map((r) => r.orderId)).size < 2)
    throw new BadRequestException('合并付款至少需要两张不同的订单');
  const difference = bill.cents - orders.reduce((sum, r) => sum + r.cents, 0);
  if (difference !== 0)
    throw new ConflictException('订单合计与收钱吧流水金额不一致，不能合并');
  const kind = 'manualCombine';
  const id = createHash('sha256')
    .update(JSON.stringify([day, kind, orders.map((r) => r.id), bill.key]))
    .digest('hex');
  return { id, kind, orders, bills: [bill], difference, confirmable: true };
}

export function reviewIds(receipt: Receipt) {
  const match = /^(?:ORDER|INITIAL):(\d+)$/.exec(receipt.id);
  return match ? ['ORDER:' + match[1], 'INITIAL:' + match[1]] : [receipt.id];
}

// Recheck the selected rows in the serializable write transaction. A first
// supplement can move a receipt from ORDER to INITIAL while the dialog is open.
export async function verifyMergeOrders(
  tx: Prisma.TransactionClient,
  receipts: Receipt[],
) {
  const ids = receipts.map((r) => r.orderId);
  const [orders, snapshots, prior] = await Promise.all([
    tx.order.findMany({
      where: { id: { in: ids }, isPaid: true, isGifted: false },
      select: { id: true, paidAmount: true, paymentTime: true },
    }),
    tx.orderReceipt.findMany({
      where: { orderId: { in: ids } },
      select: { receiptKey: true, amount: true, paidAt: true },
    }),
    tx.sqbReview.findFirst({
      where: {
        receiptId: { in: receipts.flatMap(reviewIds) },
      },
      select: { id: true },
    }),
  ]);
  if (prior) throw new ConflictException('订单已被其他人处理，请刷新');
  for (const r of receipts) {
    const order = orders.find((o) => o.id === r.orderId);
    const key = r.id.replace(/^ORDER:/, 'INITIAL:');
    const snapshot = snapshots.find((s) => s.receiptKey === key);
    const time = snapshot?.paidAt ?? order?.paymentTime;
    const amount = snapshot?.amount ?? order?.paidAmount;
    if (
      !order ||
      (snapshot ? snapshot.receiptKey : 'ORDER:' + order.id) !== r.id ||
      Math.round(Number(amount) * 100) !== r.cents ||
      !time ||
      Math.floor(+time / 1000) !==
        Date.parse(r.time.replace(' ', 'T') + '+08:00') / 1000
    )
      throw new ConflictException('订单收款已变化，请刷新后重新核对');
  }
}

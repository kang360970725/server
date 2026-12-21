import type { PrismaService } from '../prisma/prisma.service';
import { receiptRange, shanghaiReceiptDay } from './receipt-reconciliation';
import { contextOrders } from './sqb-trial';
import { firstDispatches, trialOffsets } from './sqb-offset';
import type { matchBills } from './sqb-match';

type Rows = ReturnType<typeof matchBills>;
export async function reconcileSaved(
  db: Pick<PrismaService, 'orderDispatch'>,
  rows: Rows,
) {
  return pairRows(rows, await firstDispatches(db, rows));
}
export function pairRows(rows: Rows, dispatches: Map<number, string>) {
  const { offsets, remaining } = trialOffsets(rows, dispatches);
  const reserved = new Set(offsets.map((p) => p.receipt.id));
  const open = remaining.map((row) => {
    if (row.refundTrace || !row.candidates || !reserved.size) return row;
    const candidates = row.candidates.filter((c) => !reserved.has(c.id));
    return {
      ...row,
      candidates,
      candidateCount: candidates.length,
      status: candidates.length ? 'candidate' : 'billOnly',
    };
  });
  return [
    ...open,
    ...offsets.map((p) => ({
      ...p,
      status: p.ambiguous ? 'ambiguous' : 'offset',
    })),
  ];
}

// Match hints never change the payment status, sales date, or net difference.
export async function previousUnpaid(
  db: PrismaService,
  day: string,
  difference: number,
  rows: Rows,
  offsets: ReturnType<typeof trialOffsets>['offsets'] = [],
) {
  const pairedBills = new Set(offsets.map((o) => o.bill.key));
  const pairedReceipts = new Set(offsets.map((o) => o.receipt.id));
  const { startAt } = receiptRange({ startDate: day, endDate: day });
  const previousDay = shanghaiReceiptDay(new Date(+startAt - 86400000));
  const positive = rows.filter(
    (r) =>
      !r.decision &&
      !r.refundTrace?.block &&
      (r.bill?.cents || 0) - (r.refundEffect || 0) > (r.receipt?.cents || 0) &&
      r.bill &&
      !pairedBills.has(r.bill.key),
  );
  if (
    difference <= 0 &&
    !positive.length &&
    !rows.some(
      (r) =>
        !r.decision &&
        !r.bill &&
        r.receipt &&
        !pairedReceipts.has(r.receipt.id) &&
        r.receipt.cents < 0,
    )
  )
    return;
  const alreadyCounted = new Set(
    rows.flatMap((r) =>
      r.receipt?.orderId && r.receipt.kind === 'INITIAL'
        ? [r.receipt.orderId]
        : [],
    ),
  );
  const hints = (await contextOrders(db, previousDay))
    .filter(
      (o) =>
        o.kind === '待收款' && o.cents > 0 && !alreadyCounted.has(o.orderId),
    )
    .map((o) => {
      const hits = positive.filter(
        (r) =>
          r.bill!.cents - (r.refundEffect || 0) - (r.receipt?.cents || 0) ===
          o.cents,
      );
      return {
        ...o,
        netMatch: o.cents === difference,
        hitCount: hits.length,
        hits: hits.slice(0, 5).map((r) => ({
          time: r.bill!.time,
          ref: r.bill!.refs[0],
          cents: r.bill!.cents,
        })),
      };
    })
    .sort(
      (a, b) =>
        Number(b.hitCount > 0) - Number(a.hitCount > 0) ||
        Number(b.netMatch) - Number(a.netMatch),
    );
  return { day: previousDay, orders: hints };
}

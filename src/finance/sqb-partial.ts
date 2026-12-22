import type { Row } from './sqb-follow';

const free = (r: Row) =>
  !r.decision &&
  !r.groupId &&
  !r.mergeLocked &&
  !r.poolUsed &&
  !r.poolInherited &&
  !r.poolStale &&
  !r.refundEffect &&
  !r.refundTrace &&
  !r.exchangeAdjustment &&
  !r.exchangeStale &&
  !r.duplicateAdjustment;
const stamp = (t: string) => Date.parse(t.replace(' ', 'T') + '+08:00');

// A pending refund isn't a cash outflow. Test a reduced initial charge only
// against unused funds. Keep the signed records intact for manual review.
export function partialPairs(rows: Row[]) {
  const claims = new Map<string, number>();
  const pairs = rows.flatMap((order) => {
    const r = order.receipt,
      p = r?.pendingPartial;
    if (
      !r?.orderId ||
      !p ||
      r.kind !== 'INITIAL' ||
      r.refundStatus !== 'MANUAL_REQUIRED' ||
      ['CANCELLED', 'REFUNDED'].includes(r.orderStatus) ||
      !['systemOnly', 'amount'].includes(order.status) ||
      !free(order) ||
      p.remaining <= 0 ||
      p.cents <= 0 ||
      r.cents !== p.cents + p.remaining ||
      rows.some((x) => x !== order && x.receipt?.orderId === r.orderId)
    )
      return [];
    const day = r.time.slice(0, 10);
    const delay = (x: Row) =>
      Math.abs(stamp(x.bill.time) - stamp(r.time)) / 1000;
    const hits = rows.filter(
      (x) =>
        x.bill?.day === day &&
        x.bill.cents === p.remaining &&
        (order.bill
          ? x === order
          : x.status === 'billOnly' &&
            !x.receipt &&
            !x.candidateCount &&
            !x.candidates?.length &&
            x.evidence !== 'reference' &&
            delay(x) <= 300) &&
        free(x),
    );
    for (const x of hits)
      claims.set(x.bill.key, (claims.get(x.bill.key) || 0) + 1);
    if (hits.length !== 1) return [];
    const flow = hits[0];
    // Do not reinterpret a payment if the original amount or a refund
    // is still a plausible independent candidate.
    if (
      rows.some(
        (x) =>
          x.bill &&
          x !== order &&
          ((x.bill.cents === r.cents && !x.receipt && delay(x) <= 1800) ||
            (x.bill.cents === -p.cents &&
              (!x.receipt || x.receipt.orderId === r.orderId))),
      )
    )
      return [];
    return [
      {
        order,
        flow,
        trial: {
          orderId: r.orderId,
          serial: r.serial,
          original: r.cents,
          pending: p.cents,
          remaining: p.remaining,
          ref: flow.bill.refs[0],
          seconds: delay(flow),
        },
      },
    ];
  });
  return pairs.filter((x) => claims.get(x.flow.bill.key) === 1);
}

import { identity, type Row } from './sqb-follow';

// Only include members of this hypothesis, never related clues. Use the
// projected net amounts; the live pool validates them again on preview.
export function splitSeed(
  day: string,
  rows: Row[],
  keys: string[],
  locked: Set<string>,
) {
  if (keys.length < 3 || keys.length > 4 || new Set(keys).size !== keys.length)
    return;
  const members = rows.filter((r) =>
    keys.includes(r.receipt?.id || r.bill?.key),
  );
  if (
    members.length !== keys.length ||
    members.some(
      (r) =>
        r.decision ||
        r.poolUsed ||
        r.poolStale ||
        r.exchangeStale ||
        r.refundTrace?.block ||
        r.mergeLocked ||
        locked.has(identity(day, r)),
    )
  )
    return;
  const orders = members.filter(
    (r) => r.status === 'systemOnly' && r.receipt && !r.bill,
  );
  if (orders.length !== 1) return;
  const t = orders[0].receipt;
  if (
    !t.orderId ||
    !['INITIAL', 'SUPPLEMENT'].includes(t.kind) ||
    t.cents <= 0 ||
    !t.time.startsWith(day) ||
    ['REFUNDED', 'CANCELLED', 'ARCHIVED'].includes(t.orderStatus) ||
    t.refundStatus
  )
    return;
  const bills = members
    .filter(
      (r) =>
        r.status === 'billOnly' &&
        !r.receipt &&
        !r.candidates?.length &&
        r.bill?.day === day &&
        r.bill.cents > 0 &&
        r.bill.refs[0],
    )
    .map((r) => r.bill);
  if (
    bills.length !== keys.length - 1 ||
    new Set(bills.map((b) => b.key)).size !== bills.length ||
    bills.reduce((n, b) => n + b.cents, 0) !== t.cents
  )
    return;
  return {
    day,
    receiptId: t.id.replace(/^INITIAL:(\d+)$/, 'ORDER:$1'),
    serial: t.serial,
    time: t.time,
    cents: t.cents,
    flows: bills.map((b) => ({
      lineKey: b.key,
      cents: b.cents,
      ref: b.refs[0],
      time: b.time,
    })),
  };
}

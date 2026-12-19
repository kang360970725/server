import type { PrismaService } from '../prisma/prisma.service';
import type { matchBills } from './sqb-match';

type Rows = ReturnType<typeof matchBills>;
const seconds = (time: string) =>
  Date.parse(time.replace(' ', 'T') + '+08:00') / 1000;
const windowSeconds = 30 * 60;
type Point = { index: number; at: number; key: string };
const chronological = (a: Point, b: Point) =>
  a.at - b.at || a.key.localeCompare(b.key);

export async function firstDispatches(
  db: Pick<PrismaService, 'orderDispatch'>,
  rows: Rows,
) {
  const ids = [
    ...new Set(
      rows.flatMap(({ receipt: r, status }) =>
        status === 'systemOnly' && r?.kind === 'INITIAL' && r.orderId
          ? [r.orderId]
          : [],
      ),
    ),
  ];
  const result = new Map<number, string>();
  if (!ids.length) return result;
  const dispatches = await db.orderDispatch.findMany({
    where: { orderId: { in: ids }, assignedAt: { not: null } },
    select: { orderId: true, assignedAt: true },
    orderBy: [{ orderId: 'asc' }, { round: 'asc' }],
  });
  for (const d of dispatches)
    if (d.assignedAt && !result.has(d.orderId))
      result.set(
        d.orderId,
        new Date(+d.assignedAt + 28800000)
          .toISOString()
          .slice(0, 19)
          .replace('T', ' '),
      );
  return result;
}

// For equal signed amounts an optimal time pairing need not cross. Maximise
// pair count, then minimise total distance. One byte per cell for backtracking.
function allocate(left: Point[], right: Point[]) {
  if (!left.length || !right.length) return [];
  left.sort(chronological);
  right.sort(chronological);
  const n = right.length,
    direction = new Uint8Array(left.length * n);
  const bonus = windowSeconds * Math.min(left.length, n) + 1;
  const score = new Float64Array(n + 1);
  const choices = new Uint32Array(left.length),
    claims = new Uint32Array(n);
  for (let i = 0; i < left.length; i++) {
    let diagonal = 0;
    for (let j = 0; j < n; j++) {
      const above = score[j + 1],
        before = score[j],
        distance = Math.abs(left[i].at - right[j].at);
      const k = i * n + j;
      score[j + 1] = Math.max(above, before);
      direction[k] = above >= before ? 1 : 2;
      if (distance <= windowSeconds) {
        choices[i]++;
        claims[j]++;
        const paired = diagonal + bonus - distance;
        if (paired > score[j + 1]) {
          direction[k] = 3;
          score[j + 1] = paired;
        }
      }
      diagonal = above;
    }
  }
  const pairs: { left: Point; right: Point; ambiguous: boolean }[] = [];
  let i = left.length - 1,
    j = n - 1;
  while (i >= 0 && j >= 0) {
    const next = direction[i * n + j];
    if (next === 3)
      pairs.push({
        left: left[i],
        right: right[j],
        ambiguous: choices[i] > 1 || claims[j] > 1,
      });
    if (next !== 2) i--;
    if (next !== 1) j--;
  }
  return pairs.reverse();
}

export function trialOffsets(rows: Rows, dispatches: Map<number, string>) {
  const taken = new Set<number>();
  const offsets: {
    bill: NonNullable<Rows[number]['bill']>;
    receipt: NonNullable<Rows[number]['receipt']>;
    basis: 'dispatch' | 'payment';
    at: string;
    delay: number;
    ambiguous: boolean;
    difference: number;
  }[] = [];
  const groups = new Map<number, { bills: Point[]; orders: number[] }>();
  const blocked = new Set<string>();
  for (const row of rows)
    if (row.evidence === 'reference' && row.bill)
      for (const ref of row.bill.refs)
        blocked.add(Math.sign(row.bill.cents) + ':' + ref);
  rows.forEach(({ bill, receipt, status, evidence }, index) => {
    const value = bill?.cents ?? receipt?.cents;
    if (
      !value ||
      evidence === 'reference' ||
      (status !== 'systemOnly' &&
        status !== 'candidate' &&
        status !== 'billOnly')
    )
      return;
    if (!groups.has(value)) groups.set(value, { bills: [], orders: [] });
    const group = groups.get(value)!;
    if (bill)
      group.bills.push({ index, at: seconds(bill.time), key: bill.key });
    else if (
      receipt &&
      !receipt.refs.some((ref) => blocked.has(Math.sign(value) + ':' + ref))
    )
      group.orders.push(index);
  });
  for (const { bills, orders } of groups.values()) {
    for (const basis of ['dispatch', 'payment'] as const) {
      const points: Point[] = [];
      for (const index of orders) {
        if (taken.has(index)) continue;
        const r = rows[index].receipt!;
        const at =
          basis === 'dispatch'
            ? r.kind === 'INITIAL' && r.orderId
              ? dispatches.get(r.orderId)
              : undefined
            : r.time;
        if (at && at.slice(0, 10) === r.time.slice(0, 10))
          points.push({ index, at: seconds(at), key: r.id });
      }
      for (const { left, right, ambiguous } of allocate(
        points,
        bills.filter((b) => !taken.has(b.index)),
      )) {
        const receipt = rows[left.index].receipt!;
        const bill = rows[right.index].bill!;
        taken.add(left.index);
        taken.add(right.index);
        offsets.push({
          bill,
          receipt,
          basis,
          at:
            basis === 'dispatch'
              ? dispatches.get(receipt.orderId!)!
              : receipt.time,
          delay: left.at - right.at,
          ambiguous,
          difference: 0,
        });
      }
    }
  }
  return { remaining: rows.filter((_, i) => !taken.has(i)), offsets };
}

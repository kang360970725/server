import { splitSeed } from './sqb-split';
import { identity, type Row } from './sqb-follow';
const day = '2026-01-02',
  time = day + ' 00:30:00';
const order: Row = {
  receipt: {
    kind: 'INITIAL',
    orderId: 1,
    id: 'INITIAL:1',
    serial: 'A',
    time,
    staff: 'test',
    refs: [],
    cents: 21800,
  },
  status: 'systemOnly',
};
const bill = (key: string, cents: number): Row => ({
  status: 'billOnly',
  bill: { key, time, day, cents, fee: null, refs: [key] },
});
const a = bill('a', 1800),
  b = bill('b', 20000),
  c = bill('c', 13000),
  d = bill('d', 7000);
const keys = ['INITIAL:1', 'a', 'b'];
it('seeds only the exact members, even with unrelated alternatives', () => {
  const seed = splitSeed(day, [order, a, b, c, d], keys, new Set());
  expect(seed.receiptId).toBe('ORDER:1');
  expect(seed.flows.map((f) => f.cents)).toEqual([1800, 20000]);
  expect(
    splitSeed(day, [order, a, b, c, d], ['INITIAL:1', 'a', 'c', 'd'], new Set())
      .flows,
  ).toHaveLength(3);
});
it('rejects stale, duplicate, reserved, or non-exact allocations', () => {
  for (const r of [
    { ...a, poolStale: true },
    { ...a, mergeLocked: true },
    { ...a, status: 'offset' },
    bill('a', 1801),
    { ...a, bill: { ...a.bill, day: '2026-01-01' } },
  ])
    expect(splitSeed(day, [order, r, b], keys, new Set())).toBeUndefined();
  expect(
    splitSeed(day, [order, a, b], keys, new Set([identity(day, order)])),
  ).toBeUndefined();
  expect(
    splitSeed(day, [order, a, b], [...keys, 'b'], new Set()),
  ).toBeUndefined();
});

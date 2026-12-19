import { matchBills } from './sqb-match';
import { previousUnpaid, reconcileSaved } from './sqb-reconcile';

const day = '2026-01-01';
const bill = {
  day,
  key: 'b',
  refs: ['ref'],
  time: day + ' 00:01:00',
  cents: 2000,
  fee: 0,
};
const receipt = {
  id: 'ORDER:1',
  serial: 'A',
  orderId: 1,
  kind: 'INITIAL',
  refs: [],
  time: day + ' 08:00:00',
  cents: 2000,
  staff: 'A',
};
it('prioritises dispatches without double counting contested receipts', async () => {
  const db = {
    orderDispatch: {
      findMany: async () => [
        { orderId: 1, assignedAt: new Date('2025-12-31T16:02:00Z') },
      ],
    },
  };
  const rows = await reconcileSaved(
    db as any,
    matchBills(day, [bill, { ...bill, key: 'c', refs: ['c'] }], [receipt], []),
  );
  expect(rows).toMatchObject([
    { status: 'billOnly' },
    { status: 'ambiguous', basis: 'dispatch' },
  ]);
  expect(
    rows.reduce(
      (sum, r) => sum + (r.bill?.cents || 0) - (r.receipt?.cents || 0),
      0,
    ),
  ).toBe(2000);
});
it('checks prior Shanghai day even with zero net and excludes gifts, paid and already linked orders', async () => {
  const openedAt = new Date('2025-12-31T12:00:00Z');
  const findMany = jest
    .fn()
    .mockResolvedValue(
      [
        {},
        {},
        { isGifted: true },
        { orderSource: 'LIVE_LUCKY_BAG_GIFT' },
        { orderSource: 'STORE_PENDING_SETTLEMENT' },
        { isPaid: true },
        { payStatus: 'SUCCESS' },
      ].map((o, i) => ({ ...o, id: i + 1, openedAt, receivableAmount: 20 })),
    );
  const db = { order: { findMany } } as any;
  const rows = matchBills(day, [bill], [receipt], []);
  const result = await previousUnpaid(db, day, 0, rows);
  expect(result).toMatchObject({
    day: '2025-12-31',
    orders: [{ orderId: 2, hitCount: 1, netMatch: false }],
  });
  expect(findMany.mock.calls[0][0].where.openedAt).toEqual({
    gte: new Date('2025-12-30T16:00:00Z'),
    lt: new Date('2025-12-31T16:00:00Z'),
  });
  expect(
    await previousUnpaid(db, day, -76700, [{ receipt, status: 'systemOnly' }]),
  ).toBeUndefined();
  expect(findMany).toHaveBeenCalledTimes(1);
});

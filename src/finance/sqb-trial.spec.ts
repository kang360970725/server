import { contextOrders, explainTrial } from './sqb-trial';
import { matchBills } from './sqb-match';
const day = '2026-12-18';
const bill = (key: string, time: string, cents = 10800) => ({
  key,
  refs: [key],
  day,
  time: day + ' ' + time,
  cents,
  fee: 0,
});
const rec = (id: string, time: string, cents = 10800) => ({
  id,
  serial: id,
  staff: 'A',
  time: day + ' ' + time,
  cents,
  refs: [id],
});
describe('read-only discrepancy analysis', () => {
  it('does not spend a receipt twice or assume a missing order for repeated amounts', () => {
    const rows = matchBills(
      day,
      [bill('x', '10:03:00'), bill('y', '12:00:00')],
      [rec('1', '10:01:00'), rec('2', '10:06:00'), rec('3', '14:30:00')],
      [],
    );
    const { amounts, confirmed, offsets } = explainTrial(rows, []);
    expect(offsets).toMatchObject([{ receipt: { id: '1' }, ambiguous: true }]);
    expect(confirmed).toHaveLength(0);
    expect(amounts).toHaveLength(1);
    expect(amounts[0].difference).toBe(-10800);
    expect(amounts[0].receipts.map((r) => r.reason)).toEqual([
      '同额超出30分钟',
      '同额超出30分钟',
    ]);
    expect(amounts[0].receipts[0]).toMatchObject({
      id: '3',
      delay: 9000,
      nearest: 0,
    });
  });
  it('ties to the signed net including refunds, supplements, recharges and reference mismatches', () => {
    const bills = [
      bill('r', '09:00:00', -2000),
      bill('m', '12:00:00', 3010),
      bill('ok', '14:00:00'),
      bill('t', '17:00:00', 1500),
    ];
    const receipts = [
      rec('r', '09:00:00', -2000),
      rec('m', '12:00:00', 3000),
      rec('ok', '14:00:00'),
      { ...rec('s', '16:00:00', 5000), kind: 'SUPPLEMENT' },
      { ...rec('z', '17:00:00', 1500), kind: 'RECHARGE' },
      rec('extra', '18:00:00', -500),
    ];
    const { amounts, confirmed } = explainTrial(
      matchBills(day, bills, receipts, []),
      [],
    );
    expect(confirmed.map((x) => x.difference)).toEqual([0, 10, 0]);
    expect(amounts.map((x) => x.difference)).toEqual([-5000, 500]);
    expect(
      [...amounts, ...confirmed].reduce((s, g) => s + g.difference, 0),
    ).toBe(
      bills.reduce((s, b) => s + b.cents, 0) -
        receipts.reduce((s, r) => s + r.cents, 0),
    );
  });
  it('keeps adjacent dates out of current cash', () => {
    const { amounts } = explainTrial(
      matchBills(
        day,
        [bill('h', '00:02:00')],
        [{ ...rec('a', '00:00:00'), time: '2026-12-17 23:59:00' }],
        [],
      ),
      [],
    );
    expect(amounts[0]).toMatchObject({
      difference: 10800,
      receipts: [],
      bills: [{ adjacent: [{ serial: 'a' }] }],
    });
  });
  it('keeps paid-flag gifts, unpaid orders and store settlements as context only', async () => {
    const base = {
      openedAt: new Date('2026-12-17T16:05:00Z'),
      receivableAmount: 108,
      originalAmount: 108,
      finalPayableAmount: 108,
      isPaid: false,
    };
    const findMany = jest.fn().mockResolvedValue([
      {
        ...base,
        id: 1,
        orderSource: 'LIVE_LUCKY_BAG_GIFT',
        isGifted: true,
        isPaid: true,
        finalPayableAmount: 0,
      },
      { ...base, id: 2 },
      { ...base, id: 3, orderSource: 'STORE_PENDING_SETTLEMENT' },
      { ...base, id: 4, isGifted: true },
      { ...base, id: 5, isPaid: true, paidAmount: 108 },
    ]);
    const context = await contextOrders({ order: { findMany } } as any, day);
    expect(findMany.mock.calls[0][0].where.openedAt).toEqual({
      gte: new Date('2026-12-17T16:00:00Z'),
      lt: new Date('2026-12-18T16:00:00Z'),
    });
    expect(context.map((o) => o.kind)).toEqual([
      '福袋免单',
      '待收款',
      '门店待结算',
      '赠送免单',
      '已收缺付款时间',
    ]);
    const { amounts } = explainTrial(
      matchBills(day, [bill('x', '00:01:00')], [], []),
      context,
    );
    expect(amounts).toHaveLength(1);
    expect(amounts[0].difference).toBe(10800);
    expect(amounts[0].receipts).toHaveLength(0);
  });
});
it('preserves the initial and supplement as distinct same-order receipts', () => {
  const parts = ['INITIAL', 'SUPPLEMENT'].map((kind, i) => ({
    ...rec(String(i), '18:30:00', 6800),
    kind,
    orderId: 42,
  }));
  const { confirmed, amounts } = explainTrial(
    matchBills(day, [bill('0', '18:30:00', 6800)], parts, []),
    [],
  );
  expect(confirmed[0].receipt.installments).toEqual({ count: 2, total: 13600 });
  expect(amounts[0].receipts[0].installments).toEqual({
    count: 2,
    total: 13600,
  });
  expect(amounts[0].difference).toBe(-6800);
});

describe('dispatch-first trial offsets', () => {
  const first = (id: number, time: string) => ({
    ...rec(String(id), time),
    orderId: id,
    kind: 'INITIAL',
  });
  it('prioritises first assignment over a closer payment and keeps the original data', async () => {
    const rows = matchBills(
      day,
      [bill('payment', '10:10:00')],
      [first(1, '14:00:00'), first(2, '10:10:00')],
      [],
    );
    const snapshot = JSON.stringify(rows);
    const { firstDispatches } = await import('./sqb-offset');
    const findMany = jest.fn().mockResolvedValue([
      { orderId: 1, assignedAt: new Date(day + 'T02:08:00Z') },
      { orderId: 1, assignedAt: new Date(day + 'T05:00:00Z') },
    ]);
    const times = await firstDispatches(
      { orderDispatch: { findMany } } as any,
      rows,
    );
    const result = explainTrial(rows, [], times);
    expect(result.offsets).toMatchObject([
      { basis: 'dispatch', receipt: { orderId: 1 }, delay: -120 },
    ]);
    expect(result.amounts[0].receipts.map((r) => r.orderId)).toEqual([2]);
    expect(JSON.stringify(rows)).toEqual(snapshot);
  });
  it('maximises one-to-one offsets before minimising total delay', () => {
    const receipts = [first(1, '14:00:00'), first(2, '15:00:00')];
    const times = new Map([
      [1, day + ' 10:00:00'],
      [2, day + ' 10:28:00'],
    ]);
    const lines = [bill('a', '10:26:00'), bill('b', '10:57:00')];
    const result = explainTrial(
      matchBills(day, lines, receipts, []),
      [],
      times,
    );
    expect(result.offsets.map((p) => [p.receipt.orderId, p.bill.key])).toEqual([
      [1, 'a'],
      [2, 'b'],
    ]);
    expect(result.amounts).toHaveLength(0);
  });
  it('uses actual supplement time, excludes opposite signs and respects the inclusive 30 minute boundary', () => {
    const rows = matchBills(
      day,
      [
        bill('x', '10:00:00'),
        bill('y', '12:30:00'),
        bill('z', '10:00:00', -10800),
      ],
      [{ ...first(1, '12:00:00'), kind: 'SUPPLEMENT' }, first(2, '10:30:01')],
      [],
    );
    const result = explainTrial(rows, [], new Map([[1, day + ' 10:00:00']]));
    expect(result.offsets).toMatchObject([
      { bill: { key: 'y' }, basis: 'payment', delay: -1800 },
    ]);
    expect(result.amounts.flatMap((g) => g.bills)).toHaveLength(2);
  });
  it('never offsets reference conflicts or changes an exact match', () => {
    const rows = matchBills(
      day,
      [bill('a', '10:00:00'), bill('b', '10:00:00'), bill('3', '10:00:00')],
      [
        { ...first(1, '10:00:00'), refs: ['a'] },
        { ...first(2, '10:00:00'), refs: ['a'] },
        first(3, '11:00:00'),
      ],
      [],
    );
    const result = explainTrial(rows, [], new Map([[3, day + ' 10:00:00']]));
    expect(result.offsets).toHaveLength(0);
    expect(result.confirmed).toHaveLength(1);
    expect(result.amounts[0].receipts).toHaveLength(2);
  });
});

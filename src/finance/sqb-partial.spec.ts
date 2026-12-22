import { dailyCheck } from './sqb-daily';
import { pendingPartial } from './receipt-reconciliation';
import { partialPairs } from './sqb-partial';
import { matchBills } from './sqb-match';
import { pairRows } from './sqb-reconcile';
import { buildChecklist } from './sqb-checklist';
import { analyse } from './sqb-analysis';
import type { Row } from './sqb-follow';

const day = '2026-12-21';
const refund = {
  status: 'MANUAL_REQUIRED',
  refundType: 'PARTIAL',
  amount: 64,
  remainingAmount: 64,
};
const receipt = {
  id: 'ORDER:1',
  orderId: 1,
  serial: 'S1',
  staff: '',
  refs: [],
  time: day + ' 17:34:51',
  kind: 'INITIAL',
  cents: 12800,
  refundStatus: refund.status,
  pendingPartial: pendingPartial([refund]),
};
const bill = {
  day,
  key: 'b',
  refs: ['flow'],
  time: day + ' 17:33:29',
  cents: 6400,
  fee: 0,
};
const rows = pairRows(matchBills(day, [bill], [receipt], []), new Map());
const statement = { count: 1, gross: 6400, refund: 0 };

it('keeps the actual shortage and groups a reduced receipt with its single near payment for review', () => {
  const before = JSON.stringify(rows);
  const result = dailyCheck(statement, rows, true);
  expect(result).toMatchObject({
    status: 'difference',
    netGap: -6400,
    systemGross: 12800,
    systemRefund: 0,
    partialTrial: {
      partials: [{ seconds: 82, remaining: 6400 }],
      systemGross: 6400,
      netGap: 0,
    },
  });
  const analysis = analyse(day, rows, []);
  expect(analysis.cards).toHaveLength(1);
  expect(analysis.cards[0]).toMatchObject({
    kind: 'partial',
    confirmable: false,
    difference: -6400,
  });
  const tasks = buildChecklist(day, rows, [], analysis, []);
  expect(tasks).toHaveLength(1);
  expect(tasks[0].title).toContain('部分退款');
  expect(tasks[0].cases).toHaveLength(2);
  expect(tasks[0].difference).toBe(-6400);
  expect(JSON.stringify(rows)).toBe(before);
});
it('supports an exact reference discrepancy, but not a successful or full refund', () => {
  const byRef = matchBills(day, [bill], [{ ...receipt, refs: bill.refs }], []);
  expect(partialPairs(byRef)).toHaveLength(1);
  for (const f of [
    { ...refund, status: 'SUCCESS' },
    { ...refund, refundType: 'FULL' },
    { ...refund, remainingAmount: 0 },
  ])
    expect(pendingPartial([f])).toBeUndefined();
  expect(pendingPartial([refund, refund])).toBeUndefined();
  const settled = matchBills(
    day,
    [
      { ...bill, cents: 12800 },
      { ...bill, cents: -6400, key: 'rf', refs: ['rf'] },
    ],
    [
      {
        ...receipt,
        refundStatus: 'SUCCESS',
        pendingPartial: undefined,
        refs: bill.refs,
      },
      {
        ...receipt,
        id: 'REFUND:1',
        kind: 'REFUND',
        cents: -6400,
        refundStatus: 'SUCCESS',
        pendingPartial: undefined,
        refs: ['rf'],
      },
    ],
    [],
  );
  const result = dailyCheck(
    { count: 2, gross: 12800, refund: 6400 },
    settled,
    true,
  );
  expect(result).toMatchObject({
    status: 'balanced',
    systemGross: 12800,
    systemRefund: 6400,
    netGap: 0,
  });
  expect(result.partialTrial).toBeUndefined();
});
it('excludes locked, allocated, late, ambiguous, supplemented and already refunded records', () => {
  const b = rows.find((x) => x.bill),
    r = rows.find((x) => x.receipt);
  for (const other of [
    { ...b, bill: { ...bill, key: 'other' } },
    { ...b, bill: { ...bill, key: 'original', cents: 12800 } },
    { ...b, bill: { ...bill, key: 'refund', cents: -6400 } },
    { ...r, receipt: { ...receipt, id: 'ORDER:2', orderId: 2 } },
    {
      ...r,
      receipt: {
        ...receipt,
        id: 'SUPPLEMENT:1',
        kind: 'SUPPLEMENT',
        cents: 100,
      },
    },
  ])
    expect(partialPairs([...rows, other])).toHaveLength(0);
  const blocked: Partial<Row>[] = [
    { mergeLocked: true },
    { poolUsed: 10 },
    { groupId: 'group' },
    { poolStale: true },
    { status: 'offset' },
    { candidateCount: 1 },
    { bill: { ...bill, time: day + ' 16:35:00' } },
  ];
  for (const attrs of blocked)
    expect(partialPairs([r, { ...b, ...attrs }])).toHaveLength(0);
  expect(
    partialPairs([
      b,
      { ...r, receipt: { ...receipt, orderStatus: 'REFUNDED' } },
    ]),
  ).toHaveLength(0);
});

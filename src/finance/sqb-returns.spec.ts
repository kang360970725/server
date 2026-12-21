import { refundIndex, RefundScope, type Flow } from './sqb-returns';
import { poolSummary } from './sqb-pool';
import type { Row } from './sqb-follow';
import type { Receipt } from './sqb-match';
import type { Prisma } from '@prisma/client';

const p: Flow = {
  key: 'p',
  cents: 10000,
  time: '2025-04-01 01:00:00',
  day: '2025-04-01',
  refs: ['888888888888', 'independent-1'],
};
const f: Flow = {
  key: 'f',
  cents: -8200,
  time: '2025-04-02 02:00:00',
  day: '2025-04-02',
  refs: ['888888888888-22', 'independent-1'],
};
const later = {
  ...f,
  key: 'later',
  time: '2025-04-02 03:00:00',
  refs: ['888888888888-33', 'independent-1'],
  cents: -1800,
};
const scope = (
  lines: Flow[],
  receipts: Receipt[] = [],
  reviews: { lineKey: string; reason: string }[] = [],
) =>
  new RefundScope(
    {
      sqbStatementLine: { findMany: async () => lines },
      sqbReview: { findMany: async () => reviews },
    } as unknown as Prisma.TransactionClient,
    async () => receipts,
  );
const row = (flow: Flow): Row => ({
  bill: { ...flow, fee: null },
  status: 'billOnly',
});

it('recognises split refunds in either import order without changing the statement', async () => {
  const s = scope([later, p, f]);
  const [orig, one, two] = await s.project([p, f, later].map(row));
  expect(orig.bill.cents).toBe(10000);
  expect(orig.refundTrace).toMatchObject({ returned: 10000, net: 0 });
  expect(orig.refundTrace.refunds.map((v) => v.key)).toEqual(['f', 'later']);
  expect(poolSummary([orig])).toMatchObject({
    raw: 10000,
    remaining: 0,
    clear: true,
  });
  expect(poolSummary([one, two])).toMatchObject({
    raw: -10000,
    remaining: 0,
    clear: true,
  });
});
it('does not use the original amount for a time match after a partial refund', async () => {
  const s = scope([f, p]);
  const rows = await s.project([
    { ...row(p), status: 'candidate', candidates: [] },
  ]);
  expect(rows[0]).toMatchObject({ status: 'changed', refundEffect: 8200 });
  expect(poolSummary(rows)).toMatchObject({
    raw: 10000,
    more: 1800,
    remaining: 1800,
    stale: 0,
    clear: false,
  });
});
it('accepts a separate refund ID with explicit original and independent references', () => {
  expect(
    refundIndex([p, { ...f, refs: ['external', ...p.refs] }]).get(p.key),
  ).toMatchObject({ net: 1800, block: undefined });
});
it.each([
  [p, { ...f, refs: ['unknown', p.refs[1]] }],
  [p, { ...f, refs: [f.refs[0]] }],
  [p, { ...f, time: '2025-03-29 01:00:00' }],
  [p, f, { ...later, cents: -1801 }],
  [p, f, { ...f, key: 'copy', cents: -100 }],
  [p, f, { ...p, key: 'other', refs: ['other', p.refs[1]] }],
  [p, { ...f, refs: ['999999999999-1', ...p.refs] }],
])('freezes weak or contradictory traces %#', (...lines: Flow[]) => {
  expect(refundIndex(lines).get(p.key)?.block).toBeTruthy();
});
it('never matches by amount or time alone', () => {
  expect(
    refundIndex([p, { ...f, refs: ['unknown'], cents: -p.cents }]).size,
  ).toBe(0);
});
it('keeps both sides open when an equivalent system refund could otherwise be counted twice', async () => {
  const s = scope(
    [p, f],
    [
      {
        id: 'REFUND:1',
        serial: 'X',
        staff: 'T',
        time: f.time,
        cents: f.cents,
        refs: [],
      },
    ],
  );
  const rows = await s.project([row(p), row(f)]);
  expect(poolSummary(rows)).toMatchObject({
    refundEffect: 0,
    refundWarnings: 1,
    more: 10000,
    less: 8200,
  });
});
it('protects a manual review from a late refund', async () => {
  const s = scope([p, f], [], [{ lineKey: 'p', reason: '已认领' }]);
  expect((await s.resolve(f.key)).block).toBeTruthy();
});

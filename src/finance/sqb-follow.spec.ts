import { SqbController } from './sqb.controller';
import { proof, identity, reviewedRows, type Row } from './sqb-follow';

const day = '2025-12-31',
  paidDay = '2026-01-01',
  reference = '000123';
const receipt = {
  id: 'ORDER:1',
  serial: 'A',
  orderId: 1,
  staff: '客服',
  time: day + ' 12:00:00',
  cents: 76700,
  refs: [],
};
const bill = {
  key: 'b',
  day: paidDay,
  time: paidDay + ' 11:20:30',
  refs: [reference],
  cents: 76700,
  fee: 5,
};
const source: Row = { receipt, status: 'systemOnly' };
const candidate: Row = { bill, status: 'billOnly' };
const caseId = identity(day, source);
const event = {
  caseId,
  day,
  paidDay,
  reference,
  action: 'reported',
  snapshot: source,
} as any;
const cloud = { day: paidDay, keys: ['b'] };
describe('unresolved discrepancies', () => {
  it('accepts an exact, independently synced transaction and preserves both signed entries', () => {
    expect(proof(event, source, [candidate], cloud)).toBe(bill);
    const decision = {
      id: 1,
      lineKey: null,
      receiptId: 'ORDER:1',
      reason: 'ok',
      operatorId: 1,
    };
    const rows = reviewedRows(
      [
        { ...source, decision },
        { ...candidate, decision },
      ],
      [{ ...event, action: 'verified', verifiedKey: 'b' }],
    );
    expect(rows.map((r) => r.status)).toEqual(['recovered', 'recovered']);
    expect(rows[0].receipt.cents).toBe(76700);
    expect(rows[1].bill.cents).toBe(76700);
  });
  it('keeps one-sided legacy notes open', () => {
    expect(
      reviewedRows(
        [
          {
            ...source,
            status: 'reviewed',
            decision: {
              id: 1,
              lineKey: null,
              receiptId: 'ORDER:1',
              reason: '已收',
              operatorId: 1,
            },
          },
        ],
        [],
      )[0].status,
    ).toBe('changed');
  });
  it('rejects missing sync, wrong dates, mismatched sums, ambiguous or reused evidence', () => {
    expect(() => proof(event, source, [candidate])).toThrow('等待');
    expect(() =>
      proof(event, source, [candidate], { ...cloud, keys: [] }),
    ).toThrow('未经');
    expect(() =>
      proof({ ...event, paidDay: day }, source, [candidate], cloud),
    ).toThrow();
    expect(() =>
      proof({ ...event, reference: 'bad' }, source, [candidate], cloud),
    ).toThrow('未找到');
    expect(() => proof(event, source, [candidate, candidate], cloud)).toThrow(
      '多笔',
    );
    expect(() =>
      proof(
        event,
        source,
        [{ ...candidate, bill: { ...bill, cents: 76699 } }],
        cloud,
      ),
    ).toThrow('金额');
    for (const status of [
      'matched',
      'candidate',
      'offset',
      'ambiguous',
      'reviewed',
      'recovered',
    ])
      expect(() =>
        proof(event, source, [{ ...candidate, status }], cloud),
      ).toThrow('占用');
  });
  it('requires the missing portion when the original payment was partial', () => {
    const partial = {
      ...source,
      status: 'amount',
      bill: { ...bill, day, key: 'a', cents: 70000 },
    };
    expect(
      proof(
        { ...event, snapshot: partial },
        partial,
        [{ ...candidate, bill: { ...bill, cents: 6700 } }],
        cloud,
      ).cents,
    ).toBe(6700);
    expect(() => proof(event, partial, [candidate], cloud)).toThrow('原差额');
  });
  it('keeps reported debt through date changes and closes only after rechecking the synced line', async () => {
    const records: any[] = [],
      reviews: any[] = [];
    const db: any = {
      order: { findMany: async () => [] },
      sqbFollowUp: {
        findFirst: async ({ where }: any) =>
          records
            .slice()
            .reverse()
            .find((e) => Object.keys(where).every((k) => e[k] === where[k])),
        findMany: async () => records,
        create: async ({ data }: any) => records.push(data),
      },
      sqbStatementLine: {
        groupBy: async () => [{ day }, { day: paidDay }],
        findMany: async () => [],
      },
      sqbReview: {
        findFirst: async () => undefined,
        groupBy: async () => [],
        createMany: jest.fn(async ({ data }) => reviews.push(...data)),
      },
      $transaction: jest.fn((fn) => fn(db)),
    };
    const c = new SqbController(db, {} as any);
    const rows = (d: string) => (d === day ? [source] : [candidate]);
    jest
      .spyOn(c as any, 'checked')
      .mockImplementation((d: string) =>
        reviews.length
          ? rows(d).map((r) => ({ ...r, status: 'recovered' }))
          : rows(d),
      );
    jest.spyOn(c as any, 'rawList').mockResolvedValue({
      count: 1,
      rows: [source, { ...candidate, bill: { ...bill, day } }],
    });
    const actor = { user: { userId: 9 } },
      input = {
        day,
        caseId,
        version: 0,
        note: '核对凭证',
        reference,
        paidDay,
        action: 'reported',
      };
    await c.follow(actor, input);
    expect(reviews).toHaveLength(0);
    expect((await c.backlog({ day: paidDay })).items[0]).toMatchObject({
      day,
      warning: '等待补收日云端账单同步',
      row: source,
    });
    await expect(c.follow(actor, input)).rejects.toThrow('更新');
    await expect(
      c.review(actor, { day, reason: '备注', receiptId: receipt.id }),
    ).rejects.toThrow();
    await expect(
      c.review(actor, {
        day,
        reason: '关联',
        receiptId: receipt.id,
        lineKey: 'b',
        reference,
      }),
    ).rejects.toThrow('登记补收');
    const verify = { ...input, version: 1, action: 'verified', key: 'b' };
    await expect(c.follow(actor, verify)).rejects.toThrow('等待');
    records.push({
      day: paidDay,
      action: 'sync',
      snapshot: { ...cloud, rows: [candidate] },
    });
    expect((await c.backlog({ day })).items[0].evidence).toEqual(bill);
    await expect(c.follow(actor, { ...verify, key: 'wrong' })).rejects.toThrow(
      '变化',
    );
    await c.follow(actor, verify);
    expect(reviews).toHaveLength(2);
    expect((await c.backlog({ day })).items).toHaveLength(0);
    expect((await c.backlog({ day })).archive).toHaveLength(1);
    await expect(c.follow(actor, verify)).rejects.toThrow();
    expect(db.sqbReview.createMany).toHaveBeenCalledTimes(1);
  });
});

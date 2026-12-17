import {
  clubOverview,
  clubScope,
  clubRange,
  composition,
  totals,
} from './club-overview';
import { clubFunds } from '../finance/operations-report';
describe('club dashboard', () => {
  it('denies before any query, and separates business and finance', async () => {
    await expect(
      clubOverview(
        {} as any,
        { permissions: ['finance:dashboard:view'] },
        'day',
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(clubScope({ roleName: '店长' })).toEqual({
      funds: false,
      members: false,
      reviews: false,
      complaints: false,
    });
    expect(
      clubScope({
        permissions: ['performance:club:view', 'orders:complaints:page'],
      }),
    ).toEqual({
      funds: false,
      members: false,
      reviews: false,
      complaints: true,
    });
    expect(clubScope({ roleName: 'SUPER_ADMIN' }).funds).toBe(true);
  });
  it('uses Monday midnight in Shanghai and caps comparisons at February end', () => {
    const now = new Date('2026-03-30T00:00:00+08:00');
    expect(+clubRange('week', now).current.gte).toBe(+now);
    expect(clubRange('month', now).previous.lt.toISOString()).toBe(
      '2026-02-28T16:00:00.000Z',
    );
    expect(() => clubRange('bad', now)).toThrow();
  });
  it('counts paid orders separately from gifts and refunds across same-name SKUs', () => {
    const now = new Date('2026-12-17T01:00:00+08:00');
    const { current, step } = clubRange('day', now);
    const r = {
      createdAt: now,
      projectId: 1,
      status: 'COMPLETED',
      revisitStatus: 'GOOD',
      isGifted: false,
      isPaid: true,
      project: { name: 'A', billingMode: 'HOURLY', gameType: 'g' },
    };
    const rows: any[] = [
      r,
      { ...r, projectId: 2, isGifted: true },
      { ...r, projectId: 2, status: 'REFUNDED' },
    ];
    expect(totals(rows, current, step)).toMatchObject({
      orders: 3,
      trend: [0, 3],
      paid: 1,
      completed: 2,
      refunded: 1,
    });
    const mix = composition(rows, '[{"id":"g","name":"Game"}]');
    expect(mix.products).toMatchObject([
      { id: 1, count: 1, paid: 1 },
      { id: 2, count: 2, paid: 0 },
    ]);
    expect(mix.games).toEqual([{ name: 'Game', count: 3 }]);
  });
  it('never infers a balance from a missing expense table', async () => {
    const db = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { day: '2026-12-01', kind: 'income', cents: 100 },
        ]),
      systemConfig: { findUnique: async () => null },
    };
    expect(
      await clubFunds(db as any, '2026-12-01', '2026-12-02'),
    ).toMatchObject({
      income: 100,
      net: null,
      other: null,
      closing: null,
      check: null,
    });
  });
  it('keeps restricted queries out of the manager response', async () => {
    const empty = async () => [],
      count = async () => 0;
    const db = {
      order: { findMany: empty, count },
      user: { groupBy: empty, findMany: empty },
      systemConfig: { findMany: empty },
      orderParticipant: { groupBy: empty },
      userLog: { groupBy: empty },
      orderDispatch: { findMany: empty },
    };
    const report = JSON.parse(
      JSON.stringify(
        await clubOverview(db as any, { roleName: 'STORE_MANAGER' }, 'week'),
      ),
    );
    for (const key of ['members', 'reviews', 'complaints', 'funds'])
      expect(report).not.toHaveProperty(key);
  });
});

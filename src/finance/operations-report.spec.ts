import { buildReport, summarize } from './operations-report';
describe('operations cash flow in cents', () => {
  it('carries prior cash and excludes later payments', () => {
    const entry = { label: 'test', refCode: '1', day: '2026-12-01' };
    expect(
      summarize(
        [
          { ...entry, kind: 'income', cents: 500, day: '2026-11-30' },
          { ...entry, kind: 'income', cents: 1023 },
          { ...entry, kind: 'refund', cents: 44 },
          { ...entry, kind: 'staff', cents: 600 },
          { ...entry, kind: 'other', cents: 300 },
          { ...entry, kind: 'other', cents: 200, day: '2027-01-01' },
        ],
        '2026-12-01',
        '2026-12-31',
        100,
      ),
    ).toEqual({
      opening: 600,
      income: 1023,
      refund: 44,
      staff: 600,
      other: 300,
      net: 79,
      closing: 679,
    });
  });
  it('uses Shanghai Mondays even at the UTC month boundary', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T16:01:00Z'));
    try {
      const db = {
        financeDailyReceipt: { findMany: async () => [] },
        systemConfig: {
          findUnique: async () => ({ enabled: true, value: '1.23' }),
        },
        $queryRaw: async () => [
          { day: '2026-11-30', kind: 'staff', cents: 20 },
        ],
      };
      const result = await buildReport(db as any, '2026-12');
      expect(result.today).toBe('2026-12-01');
      expect(result.week).toBe('2026-11-30');
      expect(result.periods.map((p) => p.net)).toEqual([0, -20, 0]);
      expect(result.report.closing).toBe(103);
      expect(result.entries).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

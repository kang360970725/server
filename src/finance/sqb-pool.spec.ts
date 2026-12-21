import { poolSummary } from './sqb-pool';
import { type Row } from './sqb-follow';

const row = (
  status: string,
  cash: number,
  system: number,
  used = 0,
  kind = 'INITIAL',
) =>
  ({
    status,
    bill: cash ? { cents: cash } : undefined,
    receipt: system ? { cents: system, kind } : undefined,
    poolUsed: used,
  }) as Row;
describe('daily close', () => {
  it('separates unverified pairings and never writes off opposing unmatched amounts', () => {
    const s = poolSummary([
      row('offset', 10800, 10800),
      row('ambiguous', 4800, 4800),
      row('billOnly', 9700, 0),
      row('systemOnly', 0, 9700, 0, 'SUPPLEMENT'),
    ]);
    expect(s).toMatchObject({
      trial: 10800,
      contested: 4800,
      raw: 0,
      remaining: 0,
      allocated: 0,
      more: 9700,
      less: 9700,
      unresolved: 2,
      clear: false,
    });
    expect(s.breakdown).toContainEqual({
      label: '补收待核实',
      count: 1,
      cents: -9700,
    });
  });
  it('keeps the unused share open and preserves the full face on both sides', () => {
    const s = poolSummary([
      row('changed', 84000, 0, 82400),
      row('grouped', 0, 32000, 32000),
      row('grouped', 0, 50400, 50400),
    ]);
    expect(s).toMatchObject({
      cash: 84000,
      system: 82400,
      raw: 1600,
      remaining: 1600,
      allocated: 82400,
      explained: 0,
      unresolved: 1,
      clear: false,
    });
  });
  it('conserves signed raw totals across verified cross-day allocations and net refunds', () => {
    const s = poolSummary([
      row('grouped', 0, 12800, 12800),
      row('recovered', 8000, 0),
      row('billOnly', -500, 0),
      row('systemOnly', 0, -300),
      row('changed', 6000, 0, 1000),
    ]);
    expect(s.raw).toBe(s.explained + s.remaining);
    expect(s.breakdown.reduce((n, v) => n + v.cents, 0)).toBe(s.remaining);
    expect(s).toMatchObject({
      explained: -3800,
      more: 5300,
      less: 500,
      remaining: 4800,
      clear: false,
    });
  });
});

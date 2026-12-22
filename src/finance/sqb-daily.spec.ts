import { dailyCheck } from './sqb-daily';
import type { Row } from './sqb-follow';

const receipt = (cents: number, status = 'matched') =>
  ({ status, bill: { cents }, receipt: { cents } }) as Row;
const statement = { count: 2, gross: 5000, refund: 2000 };
describe('daily cash reconciliation', () => {
  it('requires complete evidence, equal inflow and outflow, and no open lines', () => {
    const rows = [receipt(5000), receipt(-2000)];
    expect(dailyCheck(statement, rows, true)).toMatchObject({
      status: 'balanced',
      systemGross: 5000,
      systemRefund: 2000,
      netGap: 0,
    });
    expect(dailyCheck(statement, rows, false).status).toBe('incomplete');
    expect(dailyCheck({ ...statement, count: 0 }, [], true).status).toBe(
      'incomplete',
    );
    for (const status of ['ambiguous', 'offset', 'changed'])
      expect(
        dailyCheck(statement, [receipt(5000, status), rows[1]], true).status,
      ).toBe('pending');
  });
  it('cannot offset missing refunds against missing sales or close with notes', () => {
    const rows = [receipt(4000), receipt(-1000)];
    expect(dailyCheck(statement, rows, true)).toMatchObject({
      status: 'difference',
      netGap: 0,
      grossGap: 1000,
      refundGap: 1000,
    });
    const notes = [
      { status: 'reviewed', bill: { cents: 5000 } },
      { status: 'reviewed', receipt: { cents: 5000 } },
      receipt(-2000),
    ] as Row[];
    expect(dailyCheck(statement, notes, true).status).toBe('pending');
  });
});

import { partialPairs } from './sqb-partial';
import type { Row } from './sqb-follow';
import { poolSummary } from './sqb-pool';

// A zero net difference can mask a missing payment and an equally large refund.
// Use the original signed cash flows, not the residue after allocation.
export function dailyCheck(
  statement: { gross: number; refund: number; count: number },
  rows: Row[],
  verified: boolean,
  pool = poolSummary(rows),
) {
  let systemGross = 0,
    systemRefund = 0;
  for (const row of rows) {
    const amount = row.receipt?.cents ?? 0;
    if (amount > 0) systemGross += amount;
    else systemRefund -= amount;
  }
  const grossGap = statement.gross - systemGross;
  const refundGap = statement.refund - systemRefund;
  const netGap = grossGap - refundGap;
  const pending =
    !pool.clear ||
    rows.some((r) => r.receipt?.pendingPartial) ||
    pool.cash !== statement.gross - statement.refund ||
    rows.some((r) => r.status === 'reviewed' && (!r.bill || !r.receipt));
  const status =
    !statement.count || !verified
      ? 'incomplete'
      : grossGap || refundGap
        ? 'difference'
        : pending
          ? 'pending'
          : 'balanced';
  const partials = partialPairs(rows).map((x) => x.trial);
  const reduction = partials.reduce((sum, x) => sum + x.pending, 0);
  return {
    status,
    systemGross,
    systemRefund,
    grossGap,
    refundGap,
    netGap,
    partialTrial: reduction
      ? {
          partials,
          systemGross: systemGross - reduction,
          systemNet: systemGross - reduction - systemRefund,
          grossGap: grossGap + reduction,
          netGap: netGap + reduction,
        }
      : undefined,
  };
}

export function dailyMessage(check: ReturnType<typeof dailyCheck>) {
  switch (check.status) {
    case 'incomplete':
      return '账单完整性待确认';
    case 'pending':
      return '收退金额一致，明细待核';
    case 'difference':
      return (
        '收款差 ' +
        (check.grossGap / 100).toFixed(2) +
        ' 元，退款差 ' +
        (check.refundGap / 100).toFixed(2) +
        ' 元'
      );
    case 'balanced':
      return '收款、退款和明细已平账';
  }
}

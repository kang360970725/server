import type { Bill } from './sqb-import';
export type Receipt = {
  id: string;
  serial: string;
  orderId?: number;
  kind?: string;
  channelLabel?: string;
  orderStatus?: string;
  refundStatus?: string;
  pendingPartial?: { cents: number; remaining: number };
  time: string;
  cents: number;
  refs: string[];
  staff: string;
};
type Decision = {
  id: number;
  lineKey: string | null;
  receiptId: string | null;
  reason: string;
  operatorId: number;
};
const seconds = (s: string) =>
  Date.parse(s.replace(' ', 'T') + '+08:00') / 1000;
export function matchBills(
  day: string,
  bills: Bill[],
  receipts: Receipt[],
  decisions: Decision[],
) {
  const results: {
    status: string;
    bill?: Bill;
    receipt?: Receipt;
    decision?: Decision;
    poolInherited?: number;
    refundTrace?: import('./sqb-returns').RefundTrace;
    refundEffect?: number;
    poolUsed?: number;
    poolStale?: boolean;
    mergeLocked?: boolean;
    groupId?: string;
    groupKind?: string;
    duplicateAdjustment?: number;
    exchangeAdjustment?: number;
    exchangeSerial?: string;
    exchangeLink?: {
      originalDay: string;
      originalReference: string;
      newDay: string;
      newSerial: string;
      extraReference?: string;
    };
    exchangeStale?: boolean;
    candidates?: (Receipt & { delay: number; shared: boolean })[];
    candidateCount?: number;
    evidence?: 'reference' | 'amountTime';
  }[] = [];
  const used = new Set<string>(),
    closed = new Set<string>();
  const local = receipts.filter((r) => r.time.startsWith(day));
  // A first supplement moves the initial receipt from Order to OrderReceipt.
  // Keep earlier manual reviews attached without rewriting their stored IDs.
  const receiptKey = (id: string) => id.replace(/^INITIAL:(\d+)$/, 'ORDER:$1');
  for (const decision of decisions) {
    const bill = bills.find((b) => b.key === decision.lineKey),
      receipt = local.find(
        (r) =>
          !used.has(r.id) &&
          receiptKey(r.id) === receiptKey(decision.receiptId || ''),
      );
    if (bill) closed.add(bill.key);
    if (receipt) used.add(receipt.id);
    results.push({
      bill,
      receipt,
      decision,
      status:
        (decision.lineKey && !bill) ||
        (decision.receiptId && !receipt) ||
        (bill && receipt && bill.cents !== receipt.cents)
          ? 'changed'
          : 'reviewed',
    });
  }
  const available = local.filter((r) => !used.has(r.id));
  const index = new Map<string, Receipt[]>();
  for (const r of receipts.filter((item) => !used.has(item.id)))
    for (const ref of new Set(r.refs)) {
      const key = Math.sign(r.cents) + ':' + ref;
      index.set(key, [...(index.get(key) || []), r]);
    }
  // Neighbouring days are hints only. Never move a receipt across accounting days.
  const byAmount = new Map<number, Receipt[]>();
  for (const r of receipts) {
    const group = byAmount.get(r.cents) || [];
    group.push(r);
    byAmount.set(r.cents, group);
  }
  const pending = bills.filter((b) => !closed.has(b.key));
  const hits = pending.map((b) => [
    ...new Set(
      b.refs.flatMap((ref) => index.get(Math.sign(b.cents) + ':' + ref) || []),
    ),
  ]);
  const counts = new Map<string, number>();
  for (const set of hits)
    for (const r of set) counts.set(r.id, (counts.get(r.id) || 0) + 1);
  for (const [i, bill] of pending.entries()) {
    const receipt = hits[i][0];
    if (
      hits[i].length === 1 &&
      counts.get(receipt.id) === 1 &&
      receipt.time.startsWith(day)
    ) {
      used.add(receipt.id);
      results.push({
        bill,
        receipt,
        status: bill.cents === receipt.cents ? 'matched' : 'amount',
      });
    }
  }
  const claims = new Map<string, number>();
  const suggestions = pending.map((bill, i) => {
    if (hits[i].length === 1 && used.has(hits[i][0].id)) return undefined;
    const at = seconds(bill.time);
    const pool = hits[i].length ? hits[i] : byAmount.get(bill.cents) || [];
    const ranked = pool
      .filter((r) => !used.has(r.id) && (hits[i].length || !counts.has(r.id)))
      .map((r) => ({ ...r, delay: seconds(r.time) - at }))
      .filter((r) => hits[i].length || Math.abs(r.delay) <= 30 * 60)
      .sort(
        (a, b) =>
          Math.abs(a.delay) - Math.abs(b.delay) || a.id.localeCompare(b.id),
      );
    for (const r of ranked) claims.set(r.id, (claims.get(r.id) || 0) + 1);
    return { top: ranked.slice(0, 10), count: ranked.length };
  });
  for (const [i, bill] of pending.entries()) {
    if (!suggestions[i]) continue;
    const { top: candidates, count } = suggestions[i];
    results.push({
      bill,
      status: candidates.length ? 'candidate' : 'billOnly',
      evidence: hits[i].length ? 'reference' : 'amountTime',
      candidateCount: count,
      candidates: candidates.map((r) => ({
        ...r,
        shared: claims.get(r.id) > 1,
      })),
    });
  }
  for (const receipt of available)
    if (!used.has(receipt.id)) results.push({ receipt, status: 'systemOnly' });
  return results;
}

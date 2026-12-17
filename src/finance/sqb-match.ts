import type { Bill } from './sqb-import';
export type Receipt = {
  id: string;
  serial: string;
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
    candidates?: Receipt[];
  }[] = [];
  const used = new Set<string>(),
    closed = new Set<string>();
  const local = receipts.filter((r) => r.time.startsWith(day));
  for (const decision of decisions) {
    const bill = bills.find((b) => b.key === decision.lineKey),
      receipt = local.find((r) => r.id === decision.receiptId);
    if (bill) closed.add(bill.key);
    if (receipt) used.add(receipt.id);
    results.push({
      bill,
      receipt,
      decision,
      status:
        decision.lineKey &&
        decision.receiptId &&
        (!bill || !receipt || bill.cents !== receipt.cents)
          ? 'changed'
          : 'reviewed',
    });
  }
  const available = local.filter((r) => !used.has(r.id));
  const index = new Map<string, Receipt[]>();
  for (const r of available)
    for (const ref of new Set(r.refs)) {
      const key = Math.sign(r.cents) + ':' + ref;
      index.set(key, [...(index.get(key) || []), r]);
    }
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
    if (hits[i].length === 1 && counts.get(receipt.id) === 1) {
      used.add(receipt.id);
      results.push({
        bill,
        receipt,
        status: bill.cents === receipt.cents ? 'matched' : 'amount',
      });
    }
  }
  for (const [i, bill] of pending.entries()) {
    if (hits[i].length === 1 && counts.get(hits[i][0].id) === 1) continue;
    const candidates = hits[i].length
      ? hits[i]
      : (byAmount.get(bill.cents) || []).filter(
          (r) =>
            !used.has(r.id) &&
            r.cents === bill.cents &&
            Math.abs(seconds(r.time) - seconds(bill.time)) <= 600,
        );
    results.push({
      bill,
      status: candidates.length ? 'candidate' : 'billOnly',
      candidates: candidates.slice(0, 10),
    });
  }
  for (const receipt of available)
    if (!used.has(receipt.id)) results.push({ receipt, status: 'systemOnly' });
  return results;
}

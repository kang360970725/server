import { ConflictException } from '@nestjs/common';
import type { SqbFollowUp } from '@prisma/client';
import type { matchBills } from './sqb-match';

export type Row = ReturnType<typeof matchBills>[number];
export const delta = (row: Row) =>
  (row.bill?.cents || 0) - (row.receipt?.cents || 0);
export const identity = (day: string, r: Row) =>
  day +
  ':' +
  (r.receipt
    ? 'R:' + r.receipt.id.replace(/^INITIAL:/, 'ORDER:')
    : 'B:' + r.bill?.key);
export const openRows = (rows: Row[]) =>
  rows.filter(
    (r) =>
      !['matched', 'reviewed', 'offset', 'recovered', 'grouped'].includes(
        r.status,
      ),
  );
export type Evidence = { day: string; keys: string[] };
export function proof(
  event: SqbFollowUp,
  source: Row,
  rows: Row[],
  sync?: Evidence,
) {
  const reject = (message: string): never => {
    throw new ConflictException(message);
  };
  if (
    event.action !== 'reported' ||
    !event.paidDay ||
    event.paidDay <= event.day ||
    !event.reference ||
    !source.receipt ||
    source.receipt.cents <= 0 ||
    delta(source) >= 0 ||
    source.decision ||
    !['systemOnly', 'amount'].includes(source.status) ||
    identity(event.day, source) !== event.caseId ||
    delta(source) !== delta(event.snapshot as unknown as Row)
  )
    return reject('原差额已变化，请重新核查');
  if (!sync || sync.day !== event.paidDay)
    return reject('等待补收日云端账单同步');
  const hits = rows.filter((r) => r.bill?.refs.includes(event.reference!));
  if (hits.length !== 1)
    return reject(
      hits.length ? '流水号有多笔关联，请核查' : '同步账单未找到该流水号',
    );
  const hit = hits[0],
    bill = hit.bill!;
  if (bill.day !== event.paidDay || !sync.keys.includes(bill.key))
    return reject('该流水未经云端同步验证');
  if (bill.cents !== -delta(source)) return reject('补收金额与原差额不符');
  if (
    hit.status !== 'billOnly' ||
    hit.receipt ||
    hit.decision ||
    hit.candidates?.length
  )
    return reject('流水已占用或有其他匹配候选');
  return bill;
}
export function reviewedRows(rows: Row[], events: SqbFollowUp[]) {
  const verified = events.filter((e) => e.action === 'verified');
  for (const r of rows) {
    if (!r.decision) continue;
    const event = verified.find(
      (e) =>
        e.verifiedKey === r.bill?.key ||
        (r.receipt &&
          identity(e.day, r) === e.caseId &&
          e.day === r.receipt.time.slice(0, 10)),
    );
    if (
      event &&
      (event.verifiedKey === r.bill?.key
        ? delta(r) === -delta(event.snapshot as unknown as Row)
        : delta(r) === delta(event.snapshot as unknown as Row))
    ) {
      r.status = 'recovered';
    } else if (!r.bill || !r.receipt || delta(r) !== 0) r.status = 'changed';
  }
  for (const e of events.filter((e) => e.action === 'bundle')) {
    const { members } = e.snapshot as unknown as { members: Row[] };
    const group = members.map((m) =>
      rows.find((r) => r.decision && identity(e.day, r) === identity(e.day, m)),
    );
    if (
      group.every((r, i) => r && delta(r) === delta(members[i])) &&
      group.reduce((n, r) => n + delta(r), 0) === 0
    )
      for (const r of group) r.status = 'grouped';
  }
  return rows;
}

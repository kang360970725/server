import { hasReversal, type Exchange } from './sqb-exchange';
import type { ExchangeSource } from './sqb-exchange-source';
import { ConflictException } from '@nestjs/common';
import type { SqbFollowUp } from '@prisma/client';
import type { matchBills } from './sqb-match';

export type Row = ReturnType<typeof matchBills>[number];
export const delta = (row: Row) =>
  (row.bill?.cents || 0) -
  (row.receipt?.cents || 0) -
  (row.refundEffect || 0) -
  (row.bill ? 1 : -1) * (row.poolUsed || 0);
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
export function reviewedRows(
  rows: Row[],
  events: SqbFollowUp[],
  sources: ExchangeSource[] = [],
  corrections: {
    refundNo: string;
    orderId: number;
    amount: unknown;
    raw: unknown;
    refundType: string;
    order: { status: string };
  }[] = [],
  linked: Row[] = [],
) {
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
    const { members, kind, exchange } = e.snapshot as unknown as {
      exchange?: Exchange;
      members: Row[];
      kind: string;
    };
    const all = exchange ? [...rows, ...linked] : rows;
    const group = members.map((m) =>
      all.find((r) => r.decision && identity(e.day, r) === identity(e.day, m)),
    );
    // A duplicate adjustment is valid only while both reviewed receipts,
    // the exact payment and the committed non-cash reversal still agree.
    const duplicate = kind === 'duplicateVoid';
    const [kept, removed] = group;
    const reversal =
      duplicate &&
      corrections.find(
        (c) => c.refundNo === (e.snapshot as { refundNo?: string }).refundNo,
      );
    const audit = reversal?.raw as {
      day: string;
      receiptId: string;
      keepReceiptId: string;
      lineKey: string;
      customerPayout: boolean;
    };
    const validCorrection =
      !duplicate ||
      (reversal &&
        audit?.customerPayout === false &&
        audit.day === e.day &&
        group.length === 2 &&
        !!kept?.bill &&
        !!removed?.receipt &&
        !removed.bill &&
        kept.receipt?.id === audit.keepReceiptId &&
        kept.bill.key === audit.lineKey &&
        removed.receipt.id === audit.receiptId &&
        reversal.orderId === removed.receipt.orderId &&
        (reversal.refundType === 'FULL'
          ? reversal.order.status === 'REFUNDED' &&
            removed.receipt.kind === 'INITIAL'
          : reversal.refundType === 'PARTIAL' &&
            removed.receipt.kind === 'SUPPLEMENT') &&
        Math.round(Number(reversal.amount) * 100) === removed.receipt.cents &&
        kept.bill.cents === removed.receipt.cents &&
        group.every(
          (r, i) =>
            r.receipt.time === members[i].receipt.time &&
            r.receipt.serial === members[i].receipt.serial,
        ));
    const adjustment =
      duplicate && validCorrection
        ? removed.receipt.cents
        : exchange && !exchange.included && !exchange.priorRefundDay
          ? -exchange.refund.cents
          : 0;
    const source =
      exchange && sources.find((s) => s.refund.id === exchange.refund.id);
    const validExchange =
      !exchange ||
      (source &&
        !source.block &&
        !hasReversal(
          source,
          exchange.payment,
          ...members.flatMap((r) => (r.bill ? [r.bill] : [])),
        ) &&
        source.refund.exchangeVersion === exchange.refund.exchangeVersion &&
        all.some((r) => r.receipt?.id === exchange.refund.id) ===
          !!(exchange.included || exchange.priorRefundDay) &&
        group.every(
          (r, i) =>
            !!r &&
            (members[i].receipt
              ? r.receipt?.time === members[i].receipt.time &&
                r.receipt.cents === members[i].receipt.cents
              : !r.receipt) &&
            (members[i].bill
              ? r.bill?.key === members[i].bill.key &&
                r.bill.refs[0] === members[i].bill.refs[0] &&
                r.bill.cents === members[i].bill.cents &&
                r.bill.day === members[i].bill.day
              : !r.bill),
        ) &&
        all.some(
          (r) =>
            r.decision &&
            r.bill?.key === exchange.payment?.key &&
            r.bill?.refs[0] === exchange.payment?.refs[0] &&
            r.bill.day === exchange.payment.day &&
            r.receipt?.time === exchange.original?.time &&
            r.receipt?.orderId === exchange.refund.orderId &&
            r.receipt.cents === -exchange.refund.cents &&
            delta(r) === 0,
        ));
    if (
      (kind !== 'customerBalance' ||
        group.every(
          (r, i) =>
            r &&
            (r.receipt
              ? r.receipt.time === members[i].receipt?.time
              : r.bill?.time === members[i].bill?.time &&
                r.bill?.refs[0] === members[i].bill?.refs[0]),
        )) &&
      validCorrection &&
      validExchange &&
      group.every((r, i) => r && delta(r) === delta(members[i])) &&
      group.reduce((n, r) => n + delta(r), 0) + adjustment === 0
    ) {
      if (duplicate) removed.duplicateAdjustment = adjustment;
      if (exchange) {
        group[0].exchangeAdjustment = exchange.included
          ? 0
          : -exchange.refund.cents;
        if (exchange.priorRefundDay)
          group.find(
            (r) => r.receipt?.id === exchange.refund.id,
          ).exchangeAdjustment = exchange.refund.cents;
      }
      for (const r of group) {
        if (exchange) {
          r.exchangeSerial = exchange.refund.serial;
          r.exchangeLink = {
            originalDay: exchange.payment.day,
            originalReference: exchange.payment.refs[0],
            newDay: e.day,
            newSerial: group[0].receipt.serial,
            extraReference: group.find(
              (item) => item.bill && item.bill.key !== exchange.payment.key,
            )?.bill?.refs[0],
          };
        }
        r.status = 'grouped';
        r.groupId = e.caseId;
        r.groupKind = kind;
      }
    } else if (duplicate || kind === 'customerBalance') {
      for (const r of group) if (r) r.status = 'changed';
    } else if (exchange) {
      for (const r of group)
        if (r) {
          r.exchangeStale = true;
          r.exchangeSerial = exchange.refund.serial;
          if (delta(r)) r.status = 'changed';
        }
    }
  }
  return rows;
}

// Link unresolved cases by strong identity without exposing a member ID or game ID.
// A link navigates to another case. It is not evidence of payment or a transfer.
export function crossDayLinks(
  items: Map<string, { day: string; row: Row; stale?: boolean }>,
  orders: {
    id: number;
    customerUserId?: number | null;
    customerGameId?: string | null;
  }[],
) {
  const index = new Map(orders.map((o) => [o.id, o]));
  const byIdentity = new Map<string, string[]>();
  const result = new Map<string, { caseId: string; basis: string }[]>();
  for (const [caseId, { row, stale }] of items) {
    const o = index.get(row.receipt?.orderId);
    if (stale || !o) continue;
    const game = o.customerGameId?.trim();
    const ids = [
      o.customerUserId ? 'member:' + o.customerUserId : null,
      /^\d{5,32}$/.test(game || '') && !/^0+$/.test(game)
        ? 'game:' + game
        : null,
    ].filter(Boolean);
    const links = new Set<string>();
    for (const id of ids) {
      const prior = byIdentity.get(id) || [];
      for (const peer of prior) {
        if (links.has(peer) || items.get(peer).day === items.get(caseId).day)
          continue;
        const p = index.get(items.get(peer).row.receipt.orderId);
        if (
          o.customerUserId &&
          p.customerUserId &&
          o.customerUserId !== p.customerUserId
        )
          continue;
        links.add(peer);
        const basis = id.startsWith('member:')
          ? '同一会员'
          : '准确游戏 ID 相同';
        for (const [from, to] of [
          [caseId, peer],
          [peer, caseId],
        ]) {
          if (!result.has(from)) result.set(from, []);
          result.get(from).push({ caseId: to, basis });
        }
      }
      prior.push(caseId);
      byIdentity.set(id, prior);
    }
  }
  return result;
}

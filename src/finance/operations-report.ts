import { Prisma } from '@prisma/client';
import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { shanghaiReceiptDay } from './receipt-reconciliation';

type Flow = {
  day: string;
  kind: 'income' | 'refund' | 'staff' | 'other';
  label: string;
  refCode: string;
  channel?: string;
  cents: number;
};
export function summarize(
  rows: Flow[],
  start: string,
  end: string,
  initial = 0,
) {
  const out = {
    opening: initial,
    income: 0,
    refund: 0,
    staff: 0,
    other: 0,
    net: 0,
    closing: 0,
  };
  for (const row of rows) {
    if (row.day > end) continue;
    const value = row.kind === 'income' ? row.cents : -row.cents;
    if (row.day < start) out.opening += value;
    else {
      out[row.kind] += row.cents;
      out.net += value;
    }
  }
  out.closing = out.opening + out.net;
  return out;
}
export async function buildReport(db: PrismaService, month: string) {
  const today = shanghaiReceiptDay(new Date()),
    first = today.slice(0, 7) + '-01';
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month) || month > today.slice(0, 7))
    throw new BadRequestException('月份无效');
  const monday = new Date(today);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const week = monday.toISOString().slice(0, 10);
  const { data, initial } = await readFlows(db, today, month, true);
  const entries = data
    .filter((r) => r.day.startsWith(month))
    .map((r) => ({ ...r, sqb: isSqb(r) }));
  const statements = await db.financeDailyReceipt.findMany({
    where: { day: { startsWith: month + '-' } },
    orderBy: { version: 'desc' },
  });
  return {
    checks: reconcileMonth(month, today, entries, statements),
    initial,
    today,
    week,
    periods: [today, week, first].map((start) =>
      summarize(data, start, today, initial),
    ),
    month,
    report: summarize(data, month + '-01', month + '-31', initial),
    entries,
  };
}

type Statement = {
  day: string;
  gross: unknown;
  refund: unknown;
  version: number;
  note: string;
};
function isSqb(row: Flow) {
  const channels = new Set([
    'SQB_DUPLICATE_VOID',
    'SHOUQIANBA_WAP',
    'MANUAL_SHOUQIANBA',
    'MANUAL_CONFIRMED',
    'MANUAL',
  ]);
  return (
    channels.has(row.channel || '') && ['income', 'refund'].includes(row.kind)
  );
}
export function reconcileMonth(
  month: string,
  today: string,
  entries: Flow[],
  statements: Statement[],
) {
  const end = new Date(
    Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0),
  ).getUTCDate();
  const days = month === today.slice(0, 7) ? Number(today.slice(-2)) : end;
  const sums = new Map<
    string,
    { gross: number; refund: number; count: number }
  >();
  for (const row of entries) {
    if (!isSqb(row)) continue;
    const s = sums.get(row.day) || { gross: 0, refund: 0, count: 0 };
    if (row.kind === 'income') s.gross += row.cents;
    else s.refund += row.cents;
    s.count += row.channel === 'SQB_DUPLICATE_VOID' ? -1 : 1;
    sums.set(row.day, s);
  }
  return Array.from({ length: days }, (_, i) => {
    const day = month + '-' + String(days - i).padStart(2, '0');
    const expected = sums.get(day) || { gross: 0, refund: 0, count: 0 };
    const record = statements.find((s) => s.day === day);
    const gross = record ? Math.round(Number(record.gross) * 100) : null;
    const refund = record ? Math.round(Number(record.refund) * 100) : null;
    return {
      day,
      expected,
      gross,
      refund,
      version: record?.version || 0,
      note: record?.note || '',
      status: !record
        ? 'missing'
        : gross === expected.gross && refund === expected.refund
          ? 'matched'
          : 'different',
      difference:
        gross === null || refund === null
          ? null
          : gross - refund - expected.gross + expected.refund,
    };
  });
}

// The club dashboard aggregates by day and never needs individual payment references.
async function readFlows(
  db: PrismaService,
  today: string,
  month: string,
  includeExpenses: boolean,
) {
  const config = await db.systemConfig.findUnique({
    where: { key: 'finance_opening_balance' },
  });
  const amount = config?.enabled ? config.value.trim() : '0';
  if (!/^-?\d{1,10}(\.\d{1,2})?$/.test(amount))
    throw new BadRequestException('请检查系统配置中的建账余额');
  const initial = Math.round(Number(amount) * 100);
  // Prisma stores instants in UTC. Expense payment dates are already Shanghai calendar days.
  // Collapse older flows before returning them from MySQL. Only the requested month needs references.
  const rows = await db.$queryRaw<Flow[]>`
 SELECT day,kind,label,channel,IF(LEFT(day,7)=${month},ref,'') AS refCode,SUM(ROUND(amount*100)) AS cents
 FROM (
 SELECT DATE_FORMAT(paidAt + INTERVAL 8 HOUR,'%Y-%m-%d') day,'income' kind,'订单收款' label,receiptKey ref,amount,channel FROM order_receipts WHERE channel NOT IN ('BALANCE','CUSTOMER_SERVICE_BALANCE')
 UNION ALL SELECT DATE_FORMAT(o.paymentTime + INTERVAL 8 HOUR,'%Y-%m-%d'),'income','订单收款',o.autoSerial,o.paidAmount,COALESCE(p.channel,CASE WHEN o.orderSource IN ('MINIAPP_SELF_SERVICE','TUTU_PLATFORM','THIRD_PARTY_TRANSFER','OFFICIAL_ACCOUNT') THEN o.orderSource ELSE 'MANUAL_CONFIRMED' END)
 FROM \`Order\` o LEFT JOIN order_payments p ON p.id=o.latestPaymentId
 WHERE o.isPaid=1 AND o.isGifted=0 AND COALESCE(p.channel,'') NOT IN ('BALANCE','CUSTOMER_SERVICE_BALANCE')
 AND NOT EXISTS (SELECT 1 FROM order_receipts r WHERE r.orderId=o.id)
 UNION ALL SELECT DATE_FORMAT(paidAt + INTERVAL 8 HOUR,'%Y-%m-%d'),'income','会员充值',rechargeNo,
 IF(channel<>'MANUAL' AND JSON_TYPE(JSON_EXTRACT(notifyRaw,'$.amount.total'))='INTEGER',JSON_UNQUOTE(JSON_EXTRACT(notifyRaw,'$.amount.total'))/100,payAmount),channel
 FROM member_recharge_orders WHERE status='SUCCESS'
 UNION ALL SELECT h.day,'income',IF(h.action='other_income','其他收入','客服余额留存'),h.reference,CAST(JSON_UNQUOTE(JSON_EXTRACT(h.snapshot,'$.balance.cents')) AS DECIMAL(12,2))/100,'MANUAL'
 FROM sqb_follow_ups h WHERE h.action IN ('balance_note','other_income')
 AND NOT EXISTS (SELECT 1 FROM sqb_follow_ups c WHERE c.caseId=h.caseId AND c.action='balance_credit')
 UNION ALL SELECT DATE_FORMAT(createdAt + INTERVAL 8 HOUR,'%Y-%m-%d'),'income','线下费用实收',CONCAT('OFF-',id),amount,'EXTERNAL' FROM offline_fee_bill_payments WHERE source='EXTERNAL'
 UNION ALL SELECT DATE_FORMAT(refundedAt + INTERVAL 8 HOUR,'%Y-%m-%d'),'refund','订单退款',refundNo,amount,channel FROM order_refunds WHERE status='SUCCESS' AND channel NOT IN ('BALANCE','CUSTOMER_SERVICE_BALANCE','SQB_DUPLICATE_VOID')
 UNION ALL SELECT JSON_UNQUOTE(JSON_EXTRACT(raw,'$.day')),'income','重复派单冲减（未向客户退款）',refundNo,-amount,channel FROM order_refunds WHERE status='SUCCESS' AND channel='SQB_DUPLICATE_VOID'
 UNION ALL SELECT DATE_FORMAT(createdAt + INTERVAL 8 HOUR,'%Y-%m-%d'),'refund','充值退款',refundNo,actualRefundAmount,'RECHARGE_REFUND' FROM member_recharge_refunds WHERE status='SUCCESS'
 UNION ALL SELECT DATE_FORMAT(createdAt + INTERVAL 8 HOUR,'%Y-%m-%d'),'staff','钱包出款',CONCAT('TX-',id,' / UID-',userId),amount,'WALLET' FROM wallet_transactions WHERE bizType='WITHDRAW_PAYOUT' AND direction='OUT' AND status='AVAILABLE'
${includeExpenses ? Prisma.sql` UNION ALL SELECT paidOn,'other',category,CONCAT('ZC-',id,IFNULL(CONCAT(' / ',paymentRef),'')),amount,'EXPENSE' FROM finance_expenses WHERE status='PAID'` : Prisma.empty}
 ) flows WHERE day<=${today} GROUP BY day,kind,label,channel,refCode ORDER BY day DESC,refCode DESC`;
  const data = rows.map((r) => ({ ...r, cents: Number(r.cents) }));
  return { data, initial, configured: !!config?.enabled };
}

export async function clubFunds(
  db: PrismaService,
  start: string,
  today: string,
) {
  const tables = await db.$queryRaw<
    { name: string }[]
  >`SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('finance_expenses','finance_daily_receipts')`;
  const expenses = tables.some((t) => t.name === 'finance_expenses');
  const { data, initial, configured } = await readFlows(
    db,
    today,
    '',
    expenses,
  );
  const { income, staff, other, refund, net, closing } = summarize(
    data,
    start,
    today,
    initial,
  );
  let check: null | { missing: number; different: number } = null;
  if (tables.some((t) => t.name === 'finance_daily_receipts')) {
    const month = today.slice(0, 7);
    const statements = await db.financeDailyReceipt.findMany({
      where: { day: { startsWith: month + '-' } },
      orderBy: { version: 'desc' },
    });
    const days = reconcileMonth(month, today, data, statements);
    check = {
      missing: days.filter((d) => d.status === 'missing').length,
      different: days.filter((d) => d.status === 'different').length,
    };
  }
  return {
    income,
    staff,
    refund,
    other: expenses ? other : null,
    net: expenses ? net : null,
    closing: expenses ? closing : null,
    configured,
    check,
  };
}

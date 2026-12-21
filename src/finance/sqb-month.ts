import { BadRequestException, ConflictException } from '@nestjs/common';
import { shanghaiReceiptDay } from './receipt-reconciliation';
import { parseBill, type Bill } from './sqb-import';
import { matchBills, type Receipt } from './sqb-match';
import { analyse } from './sqb-analysis';
import { buildChecklist } from './sqb-checklist';
import { pairRows } from './sqb-reconcile';

const DAY = 86400000;
export function monthDays(month: string, now = Date.now()) {
  if (typeof month !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month))
    throw new BadRequestException('请选择有效月份');
  const first = Date.parse(month + '-01T00:00:00+08:00');
  const days: string[] = [];
  // Each trading day becomes available at 15:00 on the next Shanghai day.
  for (let t = first; t + 39 * 3600000 <= now; t += DAY) {
    const day = shanghaiReceiptDay(new Date(t));
    if (!day.startsWith(month + '-')) break;
    days.push(day);
  }
  if (!days.length)
    throw new BadRequestException(
      '该月还没有可核对的交易日，次日 15:00 后再试',
    );
  return days;
}

export function missingRanges(days: string[], saved: Set<string>) {
  const ranges: string[][] = [];
  let current: string[] | undefined;
  for (const day of days) {
    if (saved.has(day)) {
      current = undefined;
      continue;
    }
    if (!current) ranges.push((current = []));
    current.push(day);
  }
  return ranges;
}

export function readMonthFile(
  buffer: Buffer,
  expected: string[],
  store: string,
) {
  const data = parseBill(buffer);
  if (
    !store ||
    data.missingStore ||
    data.stores.length !== 1 ||
    data.stores[0] !== store
  )
    throw new BadRequestException('导出门店与配置不一致');
  if (
    !data.verified ||
    data.duplicates ||
    data.lines.some((l) => !expected.includes(l.day))
  )
    throw new BadRequestException(
      '交易日期、汇总或重复流水校验失败，已停止试算',
    );
  return data.lines;
}

type Meta = Parameters<typeof buildChecklist>[2];
const net = (items: { cents: number }[]) =>
  items.reduce((n, l) => n + l.cents, 0);
const seconds = (s: string) =>
  Date.parse(s.replace(' ', 'T') + '+08:00') / 1000;

// A fresh projection of raw receipts, independent of saved allocations and reviews.
// No review token, writes, customer identifiers or settlement commands are returned.
export function monthTrial(
  days: string[],
  bills: Bill[],
  receipts: Receipt[],
  meta: Meta,
  saved: Set<string>,
) {
  if (new Set(bills.map((b) => b.key)).size !== bills.length)
    throw new ConflictException('跨日期流水重复，请检查账单来源');
  const dispatches = new Map<number, string>();
  for (const m of meta) {
    const first = m.dispatches.find((d) => d.assignedAt)?.assignedAt;
    if (first)
      dispatches.set(
        m.id,
        new Date(+first + 28800000)
          .toISOString()
          .slice(0, 19)
          .replace('T', ' '),
      );
  }
  const daily = days.map((day) => {
    const lines = bills.filter((b) => b.day === day);
    const local = receipts.filter((r) => r.time.startsWith(day));
    const rows = lines.length
      ? pairRows(matchBills(day, lines, local, []), dispatches)
      : [];
    return {
      day,
      source: !lines.length ? 'missing' : saved.has(day) ? 'saved' : 'preview',
      count: lines.length,
      systemCount: local.length,
      system: net(local),
      net: lines.length ? net(lines) : null,
      difference: lines.length ? net(lines) - net(local) : null,
      gross: net(lines.filter((l) => l.cents > 0)),
      refund: -net(lines.filter((l) => l.cents < 0)),
      rows,
    };
  });
  const available = daily.filter((d) => d.count).map((d) => d.day);
  const summaries = daily.map(({ rows, ...day }) => {
    // Resolve same-day splits and multi-order payments before attributing cross-day leads.
    const ids = new Set(rows.map((r) => r.receipt?.orderId));
    const dayMeta = meta.filter((m) => ids.has(m.id));
    const tasks = buildChecklist(
      day.day,
      rows,
      dayMeta,
      analyse(day.day, rows, dayMeta, [], new Set(), dispatches),
      available,
    ).map(({ title, reason, next, difference, orders, flows }) => ({
      title,
      reason,
      next,
      difference,
      orders,
      flows,
    }));
    const pairs = rows
      .filter((r) => r.bill && r.receipt)
      .map((r) => ({
        serial: r.receipt.serial,
        id: r.receipt.orderId,
        time: r.receipt.time,
        ref: r.bill.refs[0],
        at: r.bill.time,
        cents: r.receipt.cents,
        billCents: r.bill.cents,
        status: r.status,
        basis: 'basis' in r ? r.basis : 'reference',
      }));
    return { ...day, tasks, pairs };
  });
  // Only compare independently unmatched entries. Show a shared lead once
  // against its nearest order, and show competing claims without netting them.
  const unmatched = summaries.flatMap((d) =>
    d.tasks.flatMap((t) => {
      const own = t.orders.filter((o) => o.role === '本组');
      if (
        own.length !== 1 ||
        own[0].cents <= 0 ||
        t.difference !== -own[0].cents ||
        t.flows.some((f) => f.role === '本组')
      )
        return [];
      return [{ order: own[0], task: t, day: d.day }];
    }),
  );
  for (const d of summaries)
    for (const task of d.tasks) {
      const own = task.flows.filter((f) => f.role === '本组');
      if (
        own.length !== 1 ||
        task.difference !== own[0].cents ||
        task.difference <= 0 ||
        task.orders.some((o) => o.role === '本组')
      )
        continue;
      const flow = own[0];
      const candidates = unmatched
        .filter((o) => o.day !== d.day && o.order.cents === flow.cents)
        .map((o) => ({
          ...o,
          lag: Math.abs(seconds(o.order.time) - seconds(flow.time)),
        }))
        .filter((c) => c.lag <= 86400)
        .sort((a, b) => a.lag - b.lag);
      if (!candidates.length) continue;
      const first = candidates[0];
      const detail =
        '跨日同额线索 · ' +
        flow.time +
        ' 与 ' +
        first.order.serial +
        ' 相隔 ' +
        Math.round(first.lag / 60) +
        ' 分钟。' +
        (candidates.length > 1
          ? '另有 ' + (candidates.length - 1) + ' 笔同额候选，'
          : '') +
        '核对付款人及原凭证后再处理，未抵消。';
      first.task.reason.unshift(detail);
      first.task.flows.unshift({ ...flow, role: '跨日同额' });
      task.reason.unshift(detail);
      task.orders.unshift({ ...first.order, role: '跨日同额' });
      for (const other of candidates.slice(1, 4))
        other.task.reason.push(
          '相邻日 ' +
            flow.time +
            ' 的同额流水更接近 ' +
            first.order.serial +
            '，不能重复使用。',
        );
    }
  const covered = summaries.filter((d) => d.count);
  return {
    mode: 'preview' as const,
    days: summaries,
    covered: covered.length,
    net: covered.reduce((n, d) => n + d.net, 0),
    system: covered.reduce((n, d) => n + d.system, 0),
    short: covered.reduce((n, d) => n + Math.min(0, d.difference), 0),
    extra: covered.reduce((n, d) => n + Math.max(0, d.difference), 0),
  };
}

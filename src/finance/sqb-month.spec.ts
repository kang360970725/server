import {
  monthDays,
  monthTrial,
  readMonthFile,
  missingRanges,
} from './sqb-month';
import { type Receipt } from './sqb-match';
import { type Bill } from './sqb-import';

const day = '2026-12-14',
  prior = '2026-12-13';
const bill = (date: string, time: string, cents: number): Bill => ({
  day: date,
  time: date + ' ' + time,
  key: date + time,
  refs: [date + time],
  cents,
  fee: 0,
});
const receipt = (time: string, cents: number, id: string): Receipt => ({
  time: day + ' ' + time,
  cents,
  id,
  serial: id,
  orderId: Number(id),
  kind: 'INITIAL',
  refs: [],
  staff: '',
});
test('Shanghai closing boundary, leap month, missing ranges and invalid months', () => {
  const now = Date.parse('2026-12-21T15:00:00+08:00');
  expect(monthDays('2026-12', now - 1)).toHaveLength(19);
  expect(monthDays('2026-12', now)).toHaveLength(20);
  expect(monthDays('2024-02', now)).toHaveLength(29);
  expect(
    monthDays('2026-11', Date.parse('2026-12-01T14:59:59+08:00')),
  ).toHaveLength(29);
  for (const month of ['2026-13', '2026-2', '2027-01', '2026-12-01', '2026-00'])
    expect(() => monthDays(month, now)).toThrow();
  expect(
    missingRanges([prior, day, '2026-12-15', '2026-12-16'], new Set([day])),
  ).toEqual([[prior], ['2026-12-15', '2026-12-16']]);
});
test('December replay leaves original money intact and never reuses the previous evening for two orders', () => {
  const flows = [bill(prior, '23:03:10', 38800), bill(day, '01:00:30', 9600)];
  const receipts = [
    receipt('00:04:00', 38800, '1'),
    receipt('22:12:12', 38800, '2'),
    receipt('19:29:51', 25800, '3'),
    receipt('01:02:10', 8800, '4'),
  ];
  const result = monthTrial([prior, day], flows, receipts, [], new Set([day]));
  expect(result.short).toBe(-102600);
  expect(result.extra).toBe(38800);
  const tasks = result.days[1].tasks;
  expect(tasks.reduce((n, t) => n + t.difference, 0)).toBe(-102600);
  const linked = tasks.filter((t) =>
    t.flows.some((f) => f.role === '跨日同额'),
  );
  expect(linked).toHaveLength(1);
  expect(linked[0].orders[0].serial).toBe('1');
  expect(linked[0].reason.join('')).toContain('61 分钟');
  expect(result.days[0].tasks[0].difference).toBe(38800);
  expect(result.days[1].source).toBe('saved');
  expect(() =>
    monthTrial([prior, day], flows.concat(flows), receipts, [], new Set()),
  ).toThrow('重复');
});
test('missing days are excluded, refunds reduce cash, amount matches stay provisional', () => {
  const data = monthTrial(
    [prior, day],
    [bill(prior, '10:00:00', 10000), bill(prior, '12:00:00', -8200)],
    [receipt('04:00:00', 7800, '7')],
    [],
    new Set(),
  );
  expect(data.days[1]).toMatchObject({
    source: 'missing',
    difference: null,
    net: null,
    system: 7800,
  });
  expect(data).toMatchObject({ net: 1800, covered: 1, system: 0 });
  const matching = monthTrial(
    [day],
    [bill(day, '10:00:10', 10000)],
    [receipt('10:00:00', 10000, '8')],
    [],
    new Set(),
  );
  expect(matching.days[0].pairs[0]).toMatchObject({
    status: 'offset',
    basis: 'payment',
  });
});
test('only trust provider summaries for the selected store and days', () => {
  const src = [
    '交易完成时间,商户流水号,收款金额,支付手续费,结算金额,门店号',
    day + ' 00:02:00,000123,12.34,0.05,12.29,001',
    '总交易成功金额为：12.34, 总交易成功笔数为: 1, 手续费为: 0.05, 结算金额为: 12.29',
  ];
  const b = Buffer.from(src.join('\n'));
  expect(readMonthFile(b, [day], '001')).toHaveLength(1);
  expect(() => readMonthFile(b, [prior], '001')).toThrow('日期');
  expect(() => readMonthFile(b, [day], '002')).toThrow('门店');
  expect(() =>
    readMonthFile(Buffer.from(src.slice(0, 2).join('\n')), [day], '001'),
  ).toThrow('汇总');
});
test('the review list retains every unmatched entry even on a balanced day', () => {
  const flows = Array.from({ length: 24 }, (_, i) =>
    bill(day, '08:' + String(i).padStart(2, '0') + ':00', 10000 + i),
  );
  const receipts = flows.map((b, i) =>
    receipt('19:00:00', b.cents + (i % 2 ? 1000 : -1000), String(i + 1)),
  );
  flows.push(bill(day, '12:00:00', 39500), bill(day, '12:00:01', 39500));
  receipts.push(
    receipt('12:00:10', 39500, '25'),
    receipt('12:00:10', 39500, '26'),
  );
  const [result] = monthTrial([day], flows, receipts, [], new Set()).days;
  expect(result.difference).toBe(0);
  expect(result.pairs).toHaveLength(2);
  expect(result.pairs.some((p) => p.status === 'ambiguous')).toBe(true);
  const orders = result.tasks.flatMap((t) =>
    t.orders.filter((o) => o.role === '本组').map((o) => o.serial),
  );
  const refs = result.tasks.flatMap((t) =>
    t.flows.filter((f) => f.role === '本组').map((f) => f.ref),
  );
  expect([...orders, ...result.pairs.map((p) => p.serial)].sort()).toEqual(
    receipts.map((r) => r.serial).sort(),
  );
  expect([...refs, ...result.pairs.map((p) => p.ref)].sort()).toEqual(
    flows.map((b) => b.refs[0]).sort(),
  );
  expect(result.tasks.reduce((n, t) => n + t.difference, 0)).toBe(0);
});

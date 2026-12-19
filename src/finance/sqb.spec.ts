import { parseBill } from './sqb-import';
import { matchBills } from './sqb-match';
import { zipSync, strToU8 } from 'fflate';
const csv = (s: string) =>
  parseBill(
    Buffer.from(
      '交易时间,交易金额（元）,收钱吧订单号,交易类型,手续费,交易状态\n' + s,
    ),
  );
const day = '2025-01-01',
  time = day + ' 00:02:00',
  raw = time + ',12.34,000123,收款,0.05,成功';
const bill = csv(raw).lines[0];
const receipt = {
  time,
  id: 'ORDER:1',
  serial: 'A',
  refs: ['000123'],
  staff: '客服',
  cents: 1234,
};
describe('statement reconciliation', () => {
  it('preserves identifiers and separates partial refunds, duplicates and failed transactions', () => {
    const result = csv(
      [
        raw,
        raw,
        raw.replace('收款', '退款').replace('12.34', '3.99'),
        raw.replace('成功', '失败'),
      ].join('\n'),
    );
    expect(result).toMatchObject({
      duplicates: 1,
      skipped: 1,
      lines: [{ cents: 1234, fee: 5, refs: ['000123'] }, { cents: -399 }],
    });
  });
  it('reads XLSX shared strings, date serials and inline text', () => {
    const xml =
      '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>流水号</t></is></c><c r="C1" t="inlineStr"><is><t>金额</t></is></c></row><row><c r="A2"><v>45658.5</v></c><c r="B2" t="inlineStr"><is><t>00123</t></is></c><c r="C2"><v>9.9</v></c></row></sheetData></worksheet>';
    const file = zipSync({
      'xl/worksheets/sheet1.xml': strToU8(xml),
      'xl/sharedStrings.xml': strToU8('<sst><si><t>交易时间</t></si></sst>'),
    });
    expect(parseBill(Buffer.from(file)).lines[0]).toMatchObject({
      time: '2025-01-01 12:00:00',
      refs: ['00123'],
      cents: 990,
    });
  });
  it('rejects conflicting duplicate references and scientific notation', () => {
    expect(() => csv(raw + '\n' + raw.replace('12.34', '12.35'))).toThrow(
      '冲突',
    );
    expect(() => csv(raw.replace('000123', '1.2E+19'))).toThrow('文本格式');
  });
  it('flags amount discrepancies even for an exact id', () => {
    expect(matchBills(day, [bill], [receipt], [])[0].status).toBe('matched');
    expect(
      matchBills(day, [bill], [{ ...receipt, cents: 1233 }], [])[0].status,
    ).toBe('amount');
  });
  it('does not consume a receipt twice or automatically match by amount', () => {
    const other = { ...bill, key: 'second' };
    expect(
      matchBills(day, [bill, other], [receipt], []).map((x) => x.status),
    ).toEqual(['candidate', 'candidate', 'systemOnly']);
    expect(
      matchBills(
        day,
        [bill],
        [{ ...receipt, refs: [], time: '2024-12-31 23:59:59' }],
        [],
      )[0].status,
    ).toBe('candidate');
  });
  it('preserves manual links and does not double count linked orders', () => {
    expect(
      matchBills(
        day,
        [bill],
        [receipt],
        [
          {
            id: 1,
            lineKey: bill.key,
            receiptId: receipt.id,
            reason: '核实',
            operatorId: 1,
          },
        ],
      ).map((x) => x.status),
    ).toEqual(['reviewed']);
  });
});

describe('merchant platform daily export', () => {
  const header =
    '交易完成时间,商户流水号,商户内部订单号,商户订单号,收款通道订单号,收款金额,交易类型/交易模式,交易状态,支付手续费,结算金额,币种/货币类型,门店号';
  const summary =
    '总交易成功金额为：12.34, 总交易成功笔数为: 1, 手续费为: 0.05, 结算金额为: 12.29';
  const sample = [
    header,
    time + ',0001,0002,0003,0004,12.34,付款,成功,0.05,12.29,CNY,001',
    time + ',0005,0006,0007,0008,100,付款,失败,0,0,CNY,001',
    summary,
    '说明：金额定义',
  ].join('\n');
  it('verifies footer and excludes failures and account details', () => {
    expect(parseBill(Buffer.from(sample))).toMatchObject({
      verified: true,
      stores: ['001'],
      skipped: 1,
      settlement: 1229,
      lines: [{ refs: ['0001', '0004', '0003', '0002'], fee: 5, cents: 1234 }],
    });
  });
  it('halts on incorrect totals, fee, count or settlement', () => {
    for (const field of ['12.34', '0.05', '12.29', '笔数为: 1'])
      expect(() =>
        parseBill(
          Buffer.from(
            sample.replace(summary, summary.replace(field, field + '1')),
          ),
        ),
      ).toThrow();
  });
  it('shows shared candidates with signed delay, excludes distant orders and never pairs by time', () => {
    const orders = [1210, 65, -1800, 1801].map((s, i) => ({
      ...receipt,
      id: String(i),
      refs: [],
      time: new Date(Date.parse(time.replace(' ', 'T') + 'Z') + s * 1000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' '),
    }));
    const result = matchBills(day, [bill, { ...bill, key: 'b' }], orders, []);
    expect(result[0]).toMatchObject({
      status: 'candidate',
      candidateCount: 3,
      candidates: [
        { delay: 65, shared: true },
        { delay: 1210, shared: true },
        { delay: -1800, shared: true },
      ],
    });
    expect(result.filter((r) => r.status === 'systemOnly')).toHaveLength(3);
  });
});

describe('daily sync safety', () => {
  it('previews without writes and blocks automatic replacement of an existing day', async () => {
    const { SqbController } = await import('./sqb.controller');
    const createMany = jest.fn();
    const db = {
      sqbStatementLine: { findMany: async () => [], createMany },
      financeDailyReceipt: { findFirst: async () => ({ version: 1 }) },
      $transaction: jest.fn((fn) => fn(db)),
    };
    const service = {
      dashboardReconciliation: async () => ({
        data: {
          rows: [
            {
              detailRows: [
                {
                  channel: 'MANUAL',
                  receiptId: 'a',
                  paymentTime: '2024-12-31T16:03:00Z',
                  paidAmount: 12.34,
                  autoSerial: 'local',
                },
              ],
            },
          ],
        },
      }),
    };
    const controller = new SqbController(db as any, service as any);
    const file = {
      buffer: Buffer.from(
        [
          '交易完成时间,商户流水号,收款金额,支付手续费,结算金额',
          time + ',000123,12.34,0.05,12.29',
          '总交易成功金额为：12.34, 总交易成功笔数为: 1, 手续费为: 0.05, 结算金额为: 12.29',
        ].join('\n'),
      ),
    };
    const actor = { user: { userId: 1 } };
    const preview = await controller.upload(actor, file, { syncDay: day });
    expect(preview).toMatchObject({
      verified: true,
      trial: { systemCount: 1, difference: 0, matched: 0, candidates: 1 },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
    await expect(
      controller.upload(actor, file, { syncDay: day, confirm: preview.token }),
    ).rejects.toThrow('已有日账');
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe('hourly reconciliation across receipts and accounting days', () => {
  it('keeps the reviewed first payment when a supplement creates a snapshot', () => {
    const rows = matchBills(
      day,
      [bill],
      [
        { ...receipt, id: 'INITIAL:1', kind: 'INITIAL' },
        { ...receipt, id: 'SUPPLEMENT:1:2468', kind: 'SUPPLEMENT', refs: [] },
      ],
      [
        {
          id: 1,
          lineKey: bill.key,
          receiptId: 'ORDER:1',
          reason: '已核对',
          operatorId: 2,
        },
      ],
    );
    expect(rows.map((r) => [r.status, r.receipt?.kind])).toEqual([
      ['reviewed', 'INITIAL'],
      ['systemOnly', 'SUPPLEMENT'],
    ]);
  });
  it('keeps next-day reference hits as hints even outside the 30 minute window', () => {
    const rows = matchBills(
      day,
      [bill],
      [{ ...receipt, time: '2025-01-02 00:01:00', cents: 1235 }],
      [],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'candidate',
      evidence: 'reference',
      candidates: [{ delay: 86340 }],
    });
    expect(rows[0].receipt).toBeUndefined();
  });
  it('does not match a local duplicate reference if a neighbouring day also claims it', () => {
    const rows = matchBills(
      day,
      [bill],
      [receipt, { ...receipt, id: 'ORDER:2', time: '2024-12-31 23:59:00' }],
      [],
    );
    expect(rows[0]).toMatchObject({ status: 'candidate', candidateCount: 2 });
    expect(rows[1].status).toBe('systemOnly');
  });
});

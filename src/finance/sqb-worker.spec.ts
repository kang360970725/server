import { SqbController } from './sqb.controller';
import { shanghaiReceiptDay } from './receipt-reconciliation';
import * as worker from './sqb-worker';
describe('scheduled statements', () => {
  const day = shanghaiReceiptDay(new Date(Date.now() - 2 * 86400000));
  const file = Buffer.from(
    [
      '交易完成时间,商户流水号,收款金额,支付手续费,结算金额,门店号',
      day + ' 00:02:00,000123,12.34,0.05,12.29,001',
      '总交易成功金额为：12.34, 总交易成功笔数为: 1, 手续费为: 0.05, 结算金额为: 12.29',
    ].join('\n'),
  );
  const saved = process.env;
  beforeEach(() => {
    process.env = {
      ...saved,
      SQB_STORE_NO: '001',
      SQB_WORKER_URL: 'https://example.invalid',
      SQB_WORKER_SECRET: 'x'.repeat(32),
      SQB_SYNC_MODE: 'preview',
    };
    jest.spyOn(worker, 'getStatement').mockResolvedValue(file);
  });
  afterEach(() => {
    process.env = saved;
    jest.restoreAllMocks();
  });
  function setup() {
    const db = {
      order: { findMany: jest.fn().mockResolvedValue([]) },
      financeDailyReceipt: { findFirst: jest.fn(), create: jest.fn() },
      sqbStatementLine: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        createMany: jest.fn(),
      },
      $transaction: jest.fn((fn) => fn(db)),
    };
    const c = new SqbController(
      db as any,
      { dashboardReconciliation: async () => ({ data: { rows: [] } }) } as any,
    );
    return { c, db };
  }
  const actor = { user: { userId: 7 } };
  it('keeps writes disabled in preview, and blocks mismatched stores', async () => {
    const { db, c } = setup();
    expect(await c.sync(actor, { day, mode: 'preview' })).toMatchObject({
      added: 0,
      net: 1234,
      details: { amounts: [{ cents: 1234, difference: 1234 }] },
    });
    process.env.SQB_STORE_NO = '002';
    await expect(c.sync(actor, { day, mode: 'preview' })).rejects.toThrow(
      '门店',
    );
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('skips existing daily bills, imports only the missing day and marks scheduled provenance', async () => {
    const { db, c } = setup();
    process.env.SQB_SYNC_FROM = day;
    process.env.SQB_SYNC_MODE = 'import';
    db.financeDailyReceipt.findFirst.mockResolvedValueOnce({ version: 1 });
    db.sqbStatementLine.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ cents: 1234, fee: 5 }]);
    await c.scheduledSync();
    expect(worker.getStatement).toHaveBeenCalledTimes(1);
    expect(db.financeDailyReceipt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ day, operatorId: 0, gross: 12.34 }),
    });
  });
  it('does nothing without explicit configuration', async () => {
    const { c } = setup();
    delete process.env.SQB_SYNC_FROM;
    await c.scheduledSync();
    expect(worker.getStatement).not.toHaveBeenCalled();
  });
});

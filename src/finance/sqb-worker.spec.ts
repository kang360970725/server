import { SqbController } from './sqb.controller';
import { shanghaiReceiptDay } from './receipt-reconciliation';
import * as worker from './sqb-worker';
describe('scheduled statements', () => {
  const day = '2026-12-18';
  const file = Buffer.from(
    [
      '交易完成时间,商户流水号,收款金额,支付手续费,结算金额,门店号',
      day + ' 00:02:00,000123,12.34,0.05,12.29,001',
      '总交易成功金额为：12.34, 总交易成功笔数为: 1, 手续费为: 0.05, 结算金额为: 12.29',
    ].join('\n'),
  );
  const saved = process.env;
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-20T15:15:00+08:00') });
    process.env = {
      ...saved,
      SQB_STORE_NO: '001',
      SQB_WORKER_URL: 'https://example.invalid',
      SQB_WORKER_SECRET: 'x'.repeat(32),
      SQB_SYNC_MODE: 'preview',
    };
    delete process.env.SQB_SYNC_FROM;
    jest.spyOn(worker, 'getStatement').mockResolvedValue(file);
  });
  afterEach(() => {
    jest.useRealTimers();
    process.env = saved;
    jest.restoreAllMocks();
  });
  function setup() {
    const db = {
      order: { findMany: jest.fn().mockResolvedValue([]) },
      financeDailyReceipt: { findFirst: jest.fn(), create: jest.fn() },
      sqbFollowUp: {
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      sqbReview: { findMany: jest.fn().mockResolvedValue([]) },
      sqbStatementLine: {
        count: jest.fn(),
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
  it('fetches only missing ranges and always recomputes a read-only month even with import enabled', async () => {
    const { c, db } = setup();
    process.env.SQB_SYNC_MODE = 'import';
    db.sqbStatementLine.findMany.mockResolvedValue([
      {
        key: 'saved',
        time: '2026-12-19 12:00:00',
        day: '2026-12-19',
        refs: ['999'],
        fee: 0,
        cents: 500,
      },
    ]);
    const input = { month: '2026-12' };
    const a = await c.monthPreview(input);
    expect(a).toMatchObject({
      mode: 'preview',
      covered: 2,
      net: 1734,
      fetched: 1,
    });
    expect(worker.getStatement).toHaveBeenCalledWith('2026-12-01..2026-12-18');
    const b = await c.monthPreview(input);
    expect(b.fetched).toBe(0);
    expect(worker.getStatement).toHaveBeenCalledTimes(1);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.sqbStatementLine.createMany).not.toHaveBeenCalled();
    await expect(
      c.monthPreview({ ...input, confirm: true } as any),
    ).rejects.toThrow('入账');
    jest.advanceTimersByTime(15 * 60000);
    expect((await c.monthPreview(input)).fetched).toBe(1);
  });
  it('binds a historical upload to its merchant, day and reviewer before manual confirmation', async () => {
    const { db, c } = setup();
    const historyDay = '2026-10-22';
    const original = {
      buffer: Buffer.from(file.toString().replace(day, historyDay)),
    };
    const preview = await c.upload(actor, original, { historyDay });
    expect(preview).toMatchObject({
      verified: true,
      days: [historyDay],
      count: 1,
    });
    await expect(
      c.upload(actor, { buffer: file }, { historyDay }),
    ).rejects.toThrow(historyDay);
    await expect(
      c.upload(actor, original, { historyDay, syncDay: day }),
    ).rejects.toThrow();
    await expect(
      c.upload(actor, original, { historyDay, confirm: 'wrong' }),
    ).rejects.toThrow();
    await expect(
      c.upload({ user: { userId: 19 } }, original, {
        historyDay,
        confirm: preview.token,
      }),
    ).rejects.toThrow();
    await expect(
      c.upload(actor, original, { confirm: preview.token }),
    ).rejects.toThrow();
    process.env.SQB_STORE_NO = '002';
    await expect(c.upload(actor, original, { historyDay })).rejects.toThrow(
      '门店',
    );
    process.env.SQB_STORE_NO = '001';
    expect(db.$transaction).not.toHaveBeenCalled();
    db.sqbStatementLine.findMany.mockImplementation(
      async () => db.sqbStatementLine.createMany.mock.calls[0]?.[0].data || [],
    );
    await c.upload(actor, original, { historyDay, confirm: preview.token });
    expect(db.sqbFollowUp.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        day: historyDay,
        action: 'upload',
        operatorId: 7,
      }),
    });
    expect(db.financeDailyReceipt.create).toHaveBeenCalledTimes(1);
    expect(db.sqbStatementLine.createMany).toHaveBeenCalledTimes(1);
    expect(worker.getStatement).not.toHaveBeenCalled();
    db.sqbStatementLine.findFirst.mockResolvedValue({ key: 'existing' });
    await expect(c.upload(actor, original, { historyDay })).rejects.toThrow(
      '重复补录',
    );
  });
  it('rejects a concurrent saved day inside the transaction', async () => {
    const { db, c } = setup();
    const preview = await c.upload(
      actor,
      { buffer: file },
      { historyDay: day },
    );
    db.financeDailyReceipt.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ day });
    await expect(
      c.upload(
        actor,
        { buffer: file },
        { historyDay: day, confirm: preview.token },
      ),
    ).rejects.toThrow('已有日账');
    expect(db.sqbStatementLine.createMany).not.toHaveBeenCalled();
  });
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
  it('saves only confirmed previews, reloads the difference and rejects retries before download', async () => {
    const { db, c } = setup();
    const preview = await c.sync(actor, { day, mode: 'preview' });
    const confirm = {
      day,
      mode: 'confirmPreview',
      confirmation: preview.confirmation,
    };
    expect(preview.confirmation).toHaveLength(64);
    await expect(c.sync({ user: { userId: 8 } }, confirm)).rejects.toThrow(
      '重新试算',
    );
    expect(db.$transaction).not.toHaveBeenCalled();
    db.sqbStatementLine.findMany.mockImplementation(
      async () => db.sqbStatementLine.createMany.mock.calls[0]?.[0].data || [],
    );
    expect(await c.sync(actor, confirm)).toMatchObject({ added: 1 });
    db.sqbStatementLine.findFirst.mockResolvedValue({ key: 'existing' });
    expect(await c.list({ day })).toMatchObject({
      count: 1,
      syncBlocked: true,
      difference: 1234,
      rows: [{ status: 'billOnly' }],
    });
    await expect(c.sync(actor, confirm)).rejects.toThrow('无需重复抓取');
    expect(worker.getStatement).toHaveBeenCalledTimes(1);
    expect(db.sqbStatementLine.createMany).toHaveBeenCalledTimes(1);
    expect(db.financeDailyReceipt.create).toHaveBeenCalledTimes(1);
  });
  it('shows statement net less system net and retains the actual gap after review', async () => {
    const { db } = setup();
    const c = new SqbController(
      db as any,
      {
        dashboardReconciliation: async () => ({
          data: {
            rows: [
              {
                detailRows: [
                  {
                    receiptId: 'ORDER:1',
                    channel: 'MANUAL',
                    paidAmount: 12425,
                    paymentTime: day + 'T12:00:00+08:00',
                    kind: 'INITIAL',
                  },
                ],
              },
            ],
          },
        }),
      } as any,
    );
    db.sqbStatementLine.findMany.mockResolvedValue([
      {
        key: 'b',
        day,
        time: day + ' 14:00:00',
        cents: 1165800,
        refs: ['b'],
        fee: 0,
      },
    ]);
    expect(await c.list({ day })).toMatchObject({ difference: -76700 });
    db.sqbReview.findMany.mockResolvedValue([
      {
        id: 1,
        lineKey: 'b',
        receiptId: null,
        reason: '凭证待复核',
        operatorId: 7,
      },
    ]);
    expect(await c.list({ day })).toMatchObject({ difference: -76700 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('skips existing daily bills, imports only the missing day and marks scheduled provenance', async () => {
    const { db, c } = setup();
    const target = '2026-12-20';
    jest.setSystemTime(new Date('2026-12-22T15:15:00+08:00'));
    jest
      .mocked(worker.getStatement)
      .mockResolvedValue(Buffer.from(file.toString().replace(day, target)));
    process.env.SQB_SYNC_FROM = '2026-12-01';
    process.env.SQB_SYNC_MODE = 'import';
    db.financeDailyReceipt.findFirst.mockResolvedValueOnce({ version: 1 });
    db.sqbStatementLine.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          day: target,
          time: target + ' 00:02:00',
          key: 'a',
          refs: ['000123'],
          cents: 1234,
          fee: 5,
        },
      ]);
    await c.scheduledSync();
    expect(worker.getStatement).toHaveBeenCalledTimes(1);
    expect(worker.getStatement).toHaveBeenCalledWith(target);
    expect(
      db.sqbFollowUp.create.mock.calls[0][0].data.snapshot.check,
    ).toMatchObject({
      status: 'difference',
      grossGap: 1234,
      refundGap: 0,
      netGap: 1234,
    });
    expect(db.financeDailyReceipt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        day: target,
        operatorId: 0,
        gross: 12.34,
      }),
    });
  });
  it('skips an existing day even without lines or when the daily summary is missing', async () => {
    const { db, c } = setup();
    process.env.SQB_SYNC_FROM = day;
    db.financeDailyReceipt.findFirst.mockImplementation(({ where }) =>
      where.day === day ? { version: 1 } : null,
    );
    db.sqbStatementLine.findFirst.mockResolvedValue({ key: 'existing' });
    expect(await c.list({ day })).toMatchObject({
      count: 0,
      syncBlocked: true,
      syncBlockedReason: expect.stringContaining('已有日账'),
      syncSchedule: { from: '2026-12-20', times: ['15:15', '18:15', '22:15'] },
    });
    await expect(c.sync(actor, { day, mode: 'preview' })).rejects.toThrow(
      '无需重复抓取',
    );
    process.env.SQB_SYNC_MODE = 'import';
    await expect(
      c.sync(actor, { day: '2026-12-19', mode: 'import' }),
    ).rejects.toThrow('无需重复抓取');
    await c.scheduledSync();
    expect(worker.getStatement).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('blocks a simultaneous attempt, retries failures and expires only valid previews', async () => {
    const { db, c } = setup();
    const preview = () => c.sync(actor, { day, mode: 'preview' });
    jest
      .mocked(worker.getStatement)
      .mockRejectedValueOnce(new Error('采集失败'))
      .mockResolvedValueOnce(
        Buffer.from(
          '交易完成时间,商户流水号,收款金额,支付手续费,结算金额,门店号\n',
        ),
      );
    const pending = preview();
    await expect(preview()).rejects.toThrow('正在同步');
    await expect(pending).rejects.toThrow('采集失败');
    await expect(preview()).rejects.toThrow('成功交易');
    const first = await preview();
    expect((await preview()).confirmation).toBe(first.confirmation);
    expect(worker.getStatement).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(15 * 60_000);
    expect((await preview()).confirmation).toBe(first.confirmation);
    expect(worker.getStatement).toHaveBeenCalledTimes(4);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('revalidates current order amounts when confirming a cached workbook', async () => {
    const { db, c } = setup();
    const preview = await c.sync(actor, { day, mode: 'preview' });
    jest
      .spyOn(c as any, 'receipts')
      .mockResolvedValue([
        { id: 'new', time: day + ' 00:01:00', cents: 1234, refs: [] },
      ]);
    await expect(
      c.sync(actor, {
        day,
        mode: 'confirmPreview',
        confirmation: preview.confirmation,
      }),
    ).rejects.toThrow('重新试算');
    expect(worker.getStatement).toHaveBeenCalledTimes(1);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('enforces the same Shanghai date limits in list and sync', async () => {
    const { c } = setup();
    jest.setSystemTime(new Date('2026-12-20T14:59:59+08:00'));
    const yesterday = shanghaiReceiptDay(new Date(Date.now() - 86400000));
    expect(await c.list({ day: yesterday })).toMatchObject({
      syncBlocked: true,
    });
    await expect(
      c.sync(actor, { day: yesterday, mode: 'preview' }),
    ).rejects.toThrow('15:00');
    jest.advanceTimersByTime(1000);
    expect(await c.list({ day: yesterday })).toMatchObject({
      syncBlocked: false,
    });
    expect(await c.list({ day: '2026-12-13' })).toMatchObject({
      syncBlocked: false,
    });
    expect(await c.list({ day: '2026-12-12' })).toMatchObject({
      syncBlocked: false,
    });
    expect(worker.getStatement).not.toHaveBeenCalled();
  });
  it('returns no schedule without enabled credentials and a valid start day', async () => {
    expect(worker.syncCron).toBe('0 15 15,18,22 * * *');
    const { c } = setup();
    process.env.SQB_SYNC_FROM = '2026-02-30';
    const disabled = { from: null, times: [] };
    expect((await c.list({ day })).syncSchedule).toEqual(disabled);
    await c.scheduledSync();
    process.env.SQB_SYNC_FROM = day;
    delete process.env.SQB_WORKER_SECRET;
    expect((await c.list({ day })).syncSchedule).toEqual(disabled);
    await c.scheduledSync();
    expect(worker.getStatement).not.toHaveBeenCalled();
  });
  it('does nothing without explicit configuration', async () => {
    const { c } = setup();
    delete process.env.SQB_SYNC_FROM;
    await c.scheduledSync();
    expect(worker.getStatement).not.toHaveBeenCalled();
  });
  it('retries a failed download in the next slot without repeating it on heartbeats', async () => {
    const { c } = setup();
    process.env.SQB_SYNC_MODE = 'import';
    process.env.SQB_SYNC_FROM = '2026-12-20';
    const collect = jest
      .spyOn(c as any, 'collect')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({ mode: 'import', added: 1 });
    jest.setSystemTime(new Date('2026-12-21T15:15:00+08:00'));
    await c.scheduledSync();
    await c.catchUpSync();
    expect(collect).toHaveBeenCalledTimes(1);
    jest.setSystemTime(new Date('2026-12-21T18:15:00+08:00'));
    await c.catchUpSync();
    expect(collect.mock.calls).toEqual([
      ['2026-12-20', 0],
      ['2026-12-20', 0],
    ]);
  });
  it('only closes a complete current daily statement with matching sync evidence', async () => {
    const { db } = setup();
    const date = '2026-12-20';
    jest.setSystemTime(new Date('2026-12-21T15:15:00+08:00'));
    const c = new SqbController(
      db as any,
      {
        dashboardReconciliation: async () => ({
          data: {
            rows: [
              {
                detailRows: [
                  {
                    receiptId: 'ORDER:1',
                    channel: 'MANUAL',
                    paidAmount: 12.34,
                    paymentTime: date + 'T12:00:00+08:00',
                    kind: 'INITIAL',
                    autoSerial: 'refA',
                  },
                ],
              },
            ],
          },
        }),
      } as any,
    );
    db.sqbStatementLine.findMany.mockImplementation(({ where }) =>
      where.day === date
        ? [
            {
              key: 'a',
              day: date,
              time: date + ' 12:00:00',
              refs: ['refA'],
              cents: 1234,
              fee: 5,
            },
          ]
        : [],
    );
    db.financeDailyReceipt.findFirst.mockResolvedValue({
      day: date,
      version: 1,
      gross: 12.34,
      refund: 0,
    });
    let keys = ['a'];
    db.sqbFollowUp.findMany.mockImplementation(({ where }) =>
      where.action === 'sync'
        ? [
            {
              version: 1,
              operatorId: 0,
              createdAt: new Date(),
              snapshot: { keys },
            },
          ]
        : [],
    );
    expect(await c.list({ day: date })).toMatchObject({
      check: { status: 'balanced', netGap: 0 },
      syncSource: { automatic: true },
    });
    keys = ['wrong'];
    expect(await c.list({ day: date })).toMatchObject({
      check: { status: 'incomplete' },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('projects a pending partial from the daily ledger only, excluding stored value', async () => {
    const { db } = setup();
    const day = '2026-12-21';
    jest.setSystemTime(new Date('2026-12-22T15:15:00+08:00'));
    const receipt = {
      receiptId: 'ORDER:1',
      orderId: 1,
      channel: 'MANUAL_SHOUQIANBA',
      autoSerial: 'test',
      kind: 'INITIAL',
      paymentTime: day + 'T17:34:51+08:00',
      paidAmount: 128,
      refundStatus: 'MANUAL_REQUIRED',
      pendingPartial: { cents: 6400, remaining: 6400 },
    };
    const c = new SqbController(
      { ...db, orderDispatch: { findMany: async () => [] } } as any,
      {
        dashboardReconciliation: async () => ({
          data: {
            rows: [
              {
                detailRows: [
                  receipt,
                  {
                    ...receipt,
                    orderId: 2,
                    receiptId: 'ORDER:2',
                    channel: 'BALANCE',
                  },
                ],
              },
            ],
          },
        }),
      } as any,
    );
    db.sqbStatementLine.findMany.mockImplementation(({ where }) =>
      where.day === day
        ? [
            {
              key: 'flow',
              refs: ['ref'],
              day,
              time: day + ' 17:33:29',
              cents: 6400,
              fee: 0,
            },
          ]
        : [],
    );
    db.financeDailyReceipt.findFirst.mockResolvedValue({
      version: 1,
      gross: 64,
      refund: 0,
    });
    db.sqbFollowUp.findMany.mockImplementation(({ where }) =>
      where.action === 'sync'
        ? [
            {
              version: 1,
              snapshot: { keys: ['flow'] },
              createdAt: new Date(),
              operatorId: 7,
            },
          ]
        : [],
    );
    expect(await c.list({ day })).toMatchObject({
      difference: -6400,
      syncSource: { automatic: false },
      check: {
        status: 'difference',
        systemGross: 12800,
        netGap: -6400,
        partialTrial: { netGap: 0, systemNet: 6400 },
      },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(worker.getStatement).not.toHaveBeenCalled();
  });
  it('retries a transient problem only once per slot and skips a concurrently saved day', async () => {
    process.env.SQB_SYNC_MODE = 'import';
    process.env.SQB_SYNC_FROM = '2026-12-21';
    jest.setSystemTime(new Date('2026-12-22T15:15:00+08:00'));
    const { c, db } = setup();
    jest
      .mocked(worker.getStatement)
      .mockRejectedValue(new worker.StatementTransportError('采集器忙', true));
    await c.scheduledSync();
    await c.catchUpSync();
    expect(worker.getStatement).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(300000);
    await c.catchUpSync();
    jest.advanceTimersByTime(300000);
    await c.catchUpSync();
    expect(worker.getStatement).toHaveBeenCalledTimes(2);
    jest.setSystemTime(new Date('2026-12-22T18:15:00+08:00'));
    db.financeDailyReceipt.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ version: 1 });
    await c.scheduledSync();
    jest.advanceTimersByTime(300000);
    await c.catchUpSync();
    expect(worker.getStatement).toHaveBeenCalledTimes(3);
    expect((await c.list({ day: '2026-12-21' })).syncAttempt.message).toContain(
      '跳过',
    );
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('never schedules pre-cutover statements or downloads before the first slot', async () => {
    const { c } = setup();
    process.env.SQB_SYNC_MODE = 'import';
    process.env.SQB_SYNC_FROM = '2026-12-01';
    const collect = jest
      .spyOn(c as any, 'collect')
      .mockResolvedValue({ mode: 'import', added: 1 });
    jest.setSystemTime(new Date('2026-12-21T15:14:59+08:00'));
    await c.onSyncStartup();
    expect(collect).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    await c.catchUpSync();
    expect(collect.mock.calls).toEqual([['2026-12-20', 0]]);
    process.env.SQB_SYNC_FROM = '2027-01-01';
    expect(worker.syncSchedule().from).toBe('2027-01-01');
  });
  it('catches up after a restart and does not scan more than once per elapsed slot', async () => {
    const { c, db } = setup();
    process.env.SQB_SYNC_MODE = 'import';
    process.env.SQB_SYNC_FROM = '2026-12-20';
    const collect = jest
      .spyOn(c as any, 'collect')
      .mockResolvedValue({ mode: 'import', added: 3 });
    jest.setSystemTime(new Date('2026-12-22T09:00:00+08:00'));
    await c.onSyncStartup();
    expect(collect.mock.calls).toEqual([['2026-12-20', 0]]);
    jest.setSystemTime(new Date('2026-12-22T17:00:00+08:00'));
    await c.catchUpSync();
    await c.catchUpSync();
    await c.scheduledSync();
    expect(collect.mock.calls.slice(1)).toEqual([
      ['2026-12-21', 0],
      ['2026-12-20', 0],
    ]);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('explains manual-only mode, never promotes preview, skips existing daily records after restart', async () => {
    const { c, db } = setup();
    expect((await c.list({ day })).syncHint).toMatch(/preview|试算/);
    process.env.SQB_SYNC_MODE = 'import';
    expect((await c.list({ day })).syncHint).toContain('SQB_SYNC_FROM');
    await c.onSyncStartup();
    jest.setSystemTime(new Date('2026-12-21T15:15:00+08:00'));
    process.env.SQB_SYNC_FROM = ' 2026-12-20 ';
    db.financeDailyReceipt.findFirst.mockResolvedValue({ day });
    await c.onSyncStartup();
    expect((await c.list({ day })).syncAttempt.message).toContain('跳过');
    expect(worker.getStatement).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

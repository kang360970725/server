import { ConflictException } from '@nestjs/common';
import { OperationsController } from './operations.controller';
import { reconcileMonth } from './operations-report';
describe('cash book', () => {
  const actor = {
    user: {
      userId: 1,
      userType: 'FINANCE',
      roleName: 'FINANCE_MANAGER',
      permissions: ['finance:expense:manage'],
    },
  };
  const create = jest.fn().mockResolvedValue({ id: 1 });
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const controller = new OperationsController({
    financeExpense: {
      create,
      updateMany,
      findUnique: async () => ({
        status: 'PAID',
        paymentRef: 'TX1',
        voucher: '',
      }),
    },
    sqbStatementLine: { findFirst: async () => null },
    financeDailyReceipt: { findFirst: async () => ({ version: 1 }), create },
  } as any);
  const entry = {
    paidOn: '2025-01-01',
    purpose: '电费',
    category: '水电',
    amount: '10.15',
    requestKey: 'test',
  };
  beforeEach(() => jest.clearAllMocks());
  it('immediately records the payment under the authenticated operator', async () => {
    await controller.create(actor, {
      ...entry,
      status: 'PENDING',
      payerId: 99,
    });
    expect(create.mock.calls[0][0].data).toMatchObject({
      status: 'PAID',
      payerId: 1,
      amount: '10.15',
      paidOn: entry.paidOn,
    });
  });
  it.each(['-1', '0', '1.001', 'NaN'])('rejects %s', async (amount) => {
    await expect(
      controller.create(actor, { ...entry, amount }),
    ).rejects.toThrow('请检查金额');
    expect(create).not.toHaveBeenCalled();
  });
  it('voids only active entries and preserves the original reference', async () => {
    await controller.voidEntry(actor, { id: 1, reason: '重复' });
    expect(updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 1, status: 'PAID' },
      data: {
        voucher: 'TX1',
        paymentRef: null,
        status: 'VOID',
        reason: '重复',
      },
    });
  });
  it('protects imported days against hand edits', async () => {
    const locked = new OperationsController({
      financeDailyReceipt: { findFirst: async () => ({ version: 1 }), create },
      sqbStatementLine: { findFirst: async () => ({ key: 'b' }) },
    } as any);
    await expect(
      locked.daily(actor, {
        day: '2025-01-01',
        version: 1,
        gross: 1,
        refund: 0,
      }),
    ).rejects.toThrow('已有收钱吧流水');
    expect(create).not.toHaveBeenCalled();
  });
  it('prevents stale edits and accepts an explicit zero', async () => {
    const day = { day: '2025-01-01', gross: 0, refund: 0 };
    await expect(
      controller.daily(actor, { ...day, version: 0 }),
    ).rejects.toThrow(ConflictException);
    await controller.daily(actor, { ...day, version: 1 });
    expect(create.mock.calls[0][0].data.version).toBe(2);
  });
  it('keeps missing days separate from zero and detects offsetting errors', () => {
    const day = '2024-02-29',
      r = {
        day,
        kind: 'income' as const,
        channel: 'MANUAL',
        label: '充值',
        refCode: 'A',
        cents: 1000,
      };
    const rows = reconcileMonth(
      '2024-02',
      day,
      [
        r,
        { ...r, channel: 'MINIAPP_WECHAT' },
        { ...r, channel: 'SHOUQIANBA_WAP', kind: 'refund', cents: 100 },
      ],
      [
        { day, gross: 11, refund: 2, note: '', version: 1 },
        { day: '2024-02-28', gross: 0, refund: 0, note: '', version: 1 },
      ],
    );
    expect(rows).toHaveLength(29);
    expect(rows[0]).toMatchObject({
      status: 'different',
      difference: 0,
      expected: { gross: 1000, refund: 100 },
    });
    expect(rows[1].status).toBe('matched');
    expect(rows[2].status).toBe('missing');
  });
});

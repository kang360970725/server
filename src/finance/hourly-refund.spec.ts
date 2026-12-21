import { hourlyAudit, inspectHourly, manualHourlyPaid } from './hourly-refund';
const date = new Date('2025-03-04T10:00:00Z');
const order: any = {
  id: 101,
  autoSerial: 'TEST-HOURLY-101',
  openedAt: date,
  customerUserId: 123,
  paidAmount: 144,
  projectSnapshot: { billingMode: 'HOURLY' },
  status: 'REFUNDED',
  latestPayment: { channel: 'MANUAL_CONFIRMED', amount: 96 },
  refunds: [
    {
      amount: 48,
      remainingAmount: 48,
      refundType: 'PARTIAL',
      status: 'MANUAL_REQUIRED',
      createdAt: date,
    },
    {
      amount: 48,
      remainingAmount: 0,
      refundType: 'FULL',
      status: 'MANUAL_REQUIRED',
      createdAt: date,
    },
  ],
};
it('checks cumulative cash and separates pending registration from an actual refund', () => {
  expect(manualHourlyPaid(order)).toBe(14400);
  expect(inspectHourly(order, [])).toMatchObject({
    confirmed: 0,
    pending: 9600,
    gap: 4800,
    anomaly: true,
  });
  for (const channel of ['BALANCE', 'MINIAPP_WECHAT', 'SHOUQIANBA_WAP']) {
    const other = { ...order, latestPayment: { channel, amount: 96 } };
    expect(manualHourlyPaid(other)).toBeNull();
    expect(inspectHourly(other, [])).toBeUndefined();
  }
  expect(
    inspectHourly(
      { ...order, refunds: [{ channel: 'SQB_DUPLICATE_VOID' }] },
      [],
    ),
  ).toBeUndefined();
});
it('preserves a valid partial balance after additional service and detects over-refunds', () => {
  const partial = {
    ...order,
    status: 'COMPLETED',
    refunds: [order.refunds[0]],
  };
  expect(
    inspectHourly(partial, [
      { kind: 'INITIAL', amount: 96, paidAt: date },
      { kind: 'SUPPLEMENT', amount: 48, paidAt: new Date(+date + 5000) },
    ]),
  ).toMatchObject({ gap: 0, anomaly: false });
  expect(inspectHourly({ ...order, paidAmount: 80 }, [])).toMatchObject({
    gap: -1600,
    anomaly: true,
  });
});
it('paginates without writing and rejects invalid cursors', async () => {
  const db: any = {
    order: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          Array.from({ length: 201 }, (_, i) => ({ ...order, id: 201 - i })),
        ),
    },
    orderReceipt: { findMany: jest.fn().mockResolvedValue([]) },
  };
  expect(await hourlyAudit(db)).toMatchObject({ checked: 200, before: 2 });
  await expect(hourlyAudit(db, -1)).rejects.toThrow('分页');
});

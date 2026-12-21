import { exchangeSources, verifyExchangeSource } from './sqb-exchange-source';

const day = '2026-12-18';
const time = new Date(day + 'T04:16:58+08:00');
function setup() {
  const order = {
    id: 11,
    autoSerial: 'OLD-11',
    status: 'REFUNDED',
    isPaid: true,
    isGifted: false,
    paidAmount: 388,
    paymentTime: new Date('2026-12-17T23:05:09+08:00'),
    customerGameId: '123456789',
    customerUserId: 199,
    customerOriginalIdentifier: 'private-alias',
    refunds: [{ id: 15 }],
  };
  const record = {
    id: 15,
    channel: 'MANUAL_CONFIRMED',
    orderId: order.id,
    order,
    payment: {
      channel: 'MANUAL_CONFIRMED',
      status: 'SUCCESS',
      orderId: order.id,
      paymentNo: 'P-11',
    },
    currency: 'CNY',
    refundType: 'FULL',
    amount: '388.00',
    refundNo: 'R-11',
    status: 'MANUAL_REQUIRED',
    createdAt: time,
    refundedAt: time,
    updatedAt: time,
    reason: '换单，客户私密信息',
    raw: null,
  };
  const db: any = {
    orderRefund: { findMany: jest.fn().mockResolvedValue([record]) },
    sqbStatementLine: { findMany: jest.fn().mockResolvedValue([]) },
    sqbReview: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  return { db, record, order };
}

describe('replacement order refund evidence', () => {
  it('looks back from the trading day in Beijing time and keeps customer metadata internal', async () => {
    const { db } = setup();
    const [s] = await exchangeSources(db, day);
    const query = db.orderRefund.findMany.mock.calls[0][0].where;
    expect(query.OR[0].refundedAt).toEqual({
      gte: new Date('2026-09-19T00:00:00+08:00'),
      lt: new Date('2026-12-19T00:00:00+08:00'),
    });
    expect(query.status.in).toEqual(['SUCCESS', 'MANUAL_REQUIRED']);
    expect(s).toMatchObject({
      state: 'MANUAL_REQUIRED',
      refund: {
        id: 'REFUND:15',
        kind: 'REFUND',
        orderId: 11,
        serial: 'OLD-11',
        cents: -38800,
        time: '2026-12-18 04:16:58',
        exchangeVersion: expect.any(String),
      },
      customerGameId: '123456789',
      customerUserId: 199,
      originalIdentifier: 'private-alias',
    });
    expect(s.block).toBeUndefined();
    expect(s.hint).toContain('换单');
    expect(JSON.stringify([s.refund, s.hint, s.block])).not.toMatch(
      /客户私密信息|123456789|private-alias/,
    );
    expect(db.sqbReview.findFirst).not.toHaveBeenCalled();
    await expect(verifyExchangeSource(db, day, s.refund)).resolves.toEqual(s);
    expect(db.sqbReview.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { receiptId: 'REFUND:15' } }),
    );
  });
  it('permits pending manual review without an explicit remark and requires a hint for an offline closure', async () => {
    const { db, record } = setup();
    record.reason = '订单退款';
    expect((await exchangeSources(db, day))[0].block).toBeUndefined();
    record.status = 'SUCCESS';
    record.channel = 'MANUAL_OFFLINE';
    record.raw = {
      manualOfflineRefundCompleted: true,
      originalPaymentChannel: 'MANUAL_CONFIRMED',
    };
    expect((await exchangeSources(db, day))[0].block).toContain('缺少');
    record.reason = '存单，未退回客户';
    expect((await exchangeSources(db, day))[0].block).toBeUndefined();
    record.reason = '换单，未退回客户';
    expect((await exchangeSources(db, day))[0].block).toBeUndefined();
    record.raw.manualRefundConfirmationRemark = '微信转账，已退回客户';
    expect((await exchangeSources(db, day))[0].block).toContain('已退回');
  });
  it.each([
    ['external refund', { externalRefundId: 'external' }],
    ['original route', { channel: 'SHOUQIANBA_WAP' }],
    ['unknown route', { channel: 'UNKNOWN' }],
    [
      'unsupported payment',
      { payment: { channel: 'BALANCE', status: 'SUCCESS', orderId: 11 } },
    ],
    ['acknowledged refund', { reason: '换单，已实际退还客户' }],
    ['partial refund', { refundType: 'PARTIAL' }],
  ])('blocks %s even if a memo mentions a change', async (_, patch) => {
    const { db, record } = setup();
    Object.assign(record, patch);
    const [s] = await exchangeSources(db, day);
    expect(s.block).toBeTruthy();
    await expect(verifyExchangeSource(db, day, s.refund)).rejects.toThrow(
      s.block,
    );
  });
  it.each([
    { isPaid: false },
    { isGifted: true },
    { isTestPayment: true },
    { status: 'CANCELLED' },
    { paidAmount: 200 },
    { refunds: [{ id: 15 }, { id: 16 }] },
  ])('rejects inconsistent or previously refunded orders %o', async (patch) => {
    const { db, order } = setup();
    Object.assign(order, patch);
    expect((await exchangeSources(db, day))[0].block).toBeTruthy();
  });
  it('stops a later refund or a new negative statement line from being counted twice', async () => {
    const { db } = setup();
    const [s] = await exchangeSources(db, day);
    for (const other of [
      { day, cents: -38800, refs: ['other'] },
      { day: '2026-12-19', cents: -1000, refs: ['P-11'] },
    ]) {
      db.sqbStatementLine.findMany.mockResolvedValue([other]);
      const [current] = await exchangeSources(db, day);
      expect(current.refund.exchangeVersion).not.toBe(s.refund.exchangeVersion);
      expect(current.block).toContain('退款流水');
      await expect(verifyExchangeSource(db, day, s.refund)).rejects.toThrow(
        '退款流水',
      );
    }
  });
  it('rechecks ownership, state, identity, claim and amounts without touching the order', async () => {
    const { db, order, record } = setup();
    const [s] = await exchangeSources(db, day);
    await expect(
      verifyExchangeSource(db, day, { ...s.refund, cents: -1 }),
    ).rejects.toThrow('变化');
    order.customerGameId = '3333333';
    await expect(verifyExchangeSource(db, day, s.refund)).rejects.toThrow(
      '变化',
    );
    order.customerGameId = s.customerGameId;
    record.status = 'SUCCESS';
    await expect(verifyExchangeSource(db, day, s.refund)).rejects.toThrow(
      '变化',
    );
    record.status = s.state;
    db.sqbReview.findFirst.mockResolvedValueOnce({ id: 123 });
    await expect(verifyExchangeSource(db, day, s.refund)).rejects.toThrow(
      '重复抵用',
    );
    db.orderRefund.findMany.mockResolvedValueOnce([]);
    await expect(verifyExchangeSource(db, day, s.refund)).rejects.toThrow(
      '变化',
    );
  });
});

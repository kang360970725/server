import { SqbController } from './sqb.controller';
import { OrdersService } from '../orders/orders.service';
import { canCorrect, duplicatePair, correctPair } from './sqb-duplicate';
import { openRows, reviewedRows, identity, delta } from './sqb-follow';
import { matchBills } from './sqb-match';
import { reconcileSaved } from './sqb-reconcile';
import { reconcileReceipts } from './receipt-reconciliation';
import { reconcileMonth } from './operations-report';

const day = '2026-12-18';
const user = {
  userId: 28,
  permissions: ['finance:expense:manage', 'orders:detail:refund:button'],
};
const at = (time: string) => new Date(time.replace(' ', 'T') + '+08:00');
async function fixture() {
  const supplement = {
    id: 'SUPPLEMENT:1:55300',
    serial: 'FIRST',
    orderId: 1,
    kind: 'SUPPLEMENT',
    time: day + ' 15:29:51',
    staff: 'A',
    refs: [],
    cents: 39500,
  };
  const initial = {
    id: 'ORDER:2',
    serial: 'LATER',
    orderId: 2,
    kind: 'INITIAL',
    time: day + ' 03:48:30',
    staff: 'B',
    refs: [],
    cents: 39500,
  };
  const bill = {
    key: 'B1',
    time: day + ' 03:34:23',
    day,
    refs: ['paid'],
    cents: 39500,
    fee: 0,
  };
  const pair = [supplement, initial];
  const orders: any[] = pair.map((r, i) => ({
    id: r.orderId,
    autoSerial: r.serial,
    isPaid: true,
    customerGameId: '12345678',
    status: 'COMPLETED',
    projectId: 3,
    projectSnapshot: { billingMode: 'HOURLY' },
    payments: [],
    refunds: [],
    createdAt: at(i ? initial.time : '2026-12-17 22:00:00'),
    updatedAt: at(r.time),
    paidAmount: i ? 395 : 553,
    paymentTime: at(i ? initial.time : '2026-12-17 22:00:00'),
    dispatches: [],
    settlements: [{ id: 42, userId: 3, calculatedEarnings: 300 }],
  }));
  const snaps = [
    {
      orderId: 1,
      kind: 'INITIAL',
      receiptKey: 'INITIAL:1',
      amount: 158,
      paidAt: orders[0].paymentTime,
      channel: 'MANUAL_CONFIRMED',
    },
    {
      orderId: 1,
      kind: 'SUPPLEMENT',
      receiptKey: supplement.id,
      amount: 395,
      paidAt: at(supplement.time),
      channel: 'MANUAL_SHOUQIANBA',
    },
  ];
  const decisions: any[] = [],
    events: any[] = [],
    corrections: any[] = [],
    logs: any[] = [];
  const wallet: any[] = [
    {
      id: 4,
      status: 'FROZEN',
      sourceType: 'ORDER_SETTLEMENT',
      remark: '旧备注',
    },
  ];
  const db: any = {
    order: {
      findMany: async () => orders,
      findUnique: async ({ where }: any) => orders[where.id - 1],
      update: async ({ where, data }: any) =>
        Object.assign(orders[where.id - 1], data),
    },
    memberProfile: {
      findUnique: async () => ({ userId: 9 }),
      update: jest.fn(),
    },
    orderReceipt: { findMany: async () => snaps },
    orderDispatch: { findMany: async () => [], updateMany: jest.fn() },
    orderSettlement: { update: jest.fn() },
    liveTournamentEntry: { findFirst: async () => null },
    orderRefund: {
      create: async ({ data }: any) =>
        corrections.push({ ...data, order: orders[data.orderId - 1] }),
    },
    sqbReview: {
      findFirst: async () => decisions[0],
      createMany: async ({ data }: any) => decisions.push(...data),
    },
    sqbFollowUp: {
      findMany: async () => events,
      create: async ({ data }: any) => events.push(data),
    },
    memberBalanceLotUsage: { findFirst: jest.fn() },
    walletTransaction: {
      findFirst: jest.fn(),
      findMany: async () => wallet.map((t) => ({ ...t })),
      update: async ({ where, data }: any) =>
        Object.assign(
          wallet.find((t) => t.id === where.id),
          data,
        ),
    },
    userLog: { create: async ({ data }: any) => logs.push(data) },
    orderRenewalGroup: { findUnique: async () => null },
  };
  const service = Object.create(OrdersService.prototype);
  Object.assign(service, {
    refreshPlayerWorkStatusByActiveAcceptedDispatches: jest.fn(),
    reverseRenewalBonusesTx: jest.fn(),
    wallet: {
      reverseOrderSettlementEarnings: jest.fn(async () => {
        if (wallet.length) wallet[0].status = 'REVERSED';
      }),
    },
    loadOrderForSettlementTx: async () => ({ ...orders[0] }),
    buildSettlementPlanFromOrder: jest.fn(async () => ({
      settlementsToCreate: [],
    })),
    applySettlementPlanTx: jest.fn(async () => {
      wallet.push({
        id: 5,
        status: 'AVAILABLE',
        sourceType: 'ORDER_SETTLEMENT_REVERSAL',
        sourceId: 4,
      });
      return { settlements: [] };
    }),
    afterSettlementAppliedTx: jest.fn(),
    rebuildPerformanceAndFinanceByOrderId: jest.fn(),
  });
  const rows = await reconcileSaved(db, matchBills(day, [bill], pair, []));
  const input = {
    day,
    caseId: identity(
      day,
      rows.find((r) => r.status === 'systemOnly'),
    ),
    version: 0,
  };
  const preview = await duplicatePair(db, rows, input);
  const body = {
    ...input,
    token: preview.token,
    receiptId: initial.id,
    note: '已核实仅有一次服务',
    confirmed: true,
  };
  return {
    db,
    service,
    rows,
    orders,
    decisions,
    events,
    logs,
    corrections,
    wallet,
    body,
    bill,
    pair,
    supplement,
    initial,
  };
}

describe('duplicate dispatch corrections', () => {
  async function linked() {
    const f = await fixture();
    for (const o of f.orders) {
      o.customerUserId = 9;
      o.orderSource = 'CUSTOMER_SERVICE_MANUAL';
      o.latestPaymentId = o.id + 10;
      o.payments = [
        {
          id: o.latestPaymentId,
          channel: 'MANUAL_CONFIRMED',
          status: 'SUCCESS',
          amount: o.id === 1 ? 158 : 395,
          currency: 'CNY',
        },
      ];
    }
    return f;
  }
  it.each([true, false])(
    'allows linked manual 158 + 395 against 395, partial=%s',
    async (partial) => {
      const f = await linked();
      const preview = await duplicatePair(f.db, f.rows, f.body);
      expect(preview.options.map((p) => p.memberLinked)).toEqual([true, true]);
      expect(preview.token).not.toBe(f.body.token);
      const target = partial ? f.supplement : f.initial;
      await correctPair(
        f.db,
        f.service,
        user,
        { ...f.body, token: preview.token, receiptId: target.id },
        f.rows,
      );
      expect(f.corrections).toMatchObject([
        {
          orderId: target.orderId,
          amount: 395,
          remainingAmount: partial ? 158 : 0,
          raw: { customerPayout: false },
        },
      ]);
      expect(f.db.memberProfile.update).toHaveBeenCalledTimes(1);
      expect(f.logs).toHaveLength(2);
    },
  );
  it.each([
    [{ customerUserId: 8 }, '不同会员'],
    [{ balanceSettlementMode: 'RESERVE_CAPTURE' }, '储值'],
    [{ balanceCapturedAmount: 1 }, '储值'],
    [{ balanceReservationStatus: 'HELD' }, '储值'],
    [{ balancePendingSupplementAmount: 1 }, '储值'],
    [{ memberBalanceReservation: { id: 1 } }, '储值'],
    [{ payments: [] }, '缺少'],
    [{ payments: [{ channel: 'BALANCE' }] }, '储值'],
    [
      {
        payments: [
          {
            channel: 'MANUAL',
            id: 11,
            amount: 100,
            status: 'SUCCESS',
            currency: 'CNY',
          },
        ],
      },
      '金额',
    ],
  ] as const)(
    'blocks incompatible payment evidence %j',
    async (change, reason) => {
      const f = await linked();
      Object.assign(f.orders[0], change);
      await expect(duplicatePair(f.db, f.rows, f.body)).rejects.toThrow(reason);
      expect(f.corrections).toHaveLength(0);
    },
  );
  it.each(['walletTransaction', 'memberBalanceLotUsage'])(
    'rejects contradictory balance evidence in %s after preview',
    async (table) => {
      const f = await linked();
      const preview = await duplicatePair(f.db, f.rows, f.body);
      f.db[table].findFirst.mockResolvedValue({ id: 123 });
      await expect(
        correctPair(
          f.db,
          f.service,
          user,
          { ...f.body, token: preview.token },
          f.rows,
        ),
      ).rejects.toThrow('储值扣款');
      expect(f.decisions).toHaveLength(0);
      expect(f.corrections).toHaveLength(0);
    },
  );

  it('checks stored value again in the order service before writes', async () => {
    const f = await linked();
    f.db.order.findUnique = async () => ({
      ...f.orders[1],
      balanceReservedAmount: 395,
    });
    await expect(
      f.service.correctDuplicateReceiptTx(f.db, {
        orderId: 2,
        keepOrderId: 1,
        cents: 395,
        partial: false,
      }),
    ).rejects.toThrow('储值');
    expect(f.corrections).toHaveLength(0);
    expect(f.decisions).toHaveLength(0);
  });

  it('executes the recheck and writes in the same serializable transaction, and fails closed if the wallet is inconsistent', async () => {
    const f = await fixture();
    f.orders[1].settlements[0].finalEarnings = 300;
    f.wallet.length = 0;
    const db: any = { $transaction: jest.fn(async (run) => run(f.db)) };
    const api = new SqbController(db, {} as any, f.service);
    const checked = jest.spyOn(api as any, 'checked').mockResolvedValue(f.rows);
    await expect(api.voidDuplicate({ user }, f.body)).rejects.toThrow(
      '钱包流水不一致',
    );
    expect(db.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ isolationLevel: 'Serializable' }),
    );
    expect(checked).toHaveBeenCalledWith(day, f.db);
    expect(f.events).toHaveLength(0);
    expect(f.logs).toHaveLength(0);
  });

  it('retains the reversal record if a refunded order is later selected for deletion', async () => {
    const service = Object.create(OrdersService.prototype);
    const tx = {
      $queryRawUnsafe: jest.fn(),
      order: {
        findUnique: async () => ({
          id: 2,
          status: 'REFUNDED',
          refunds: [{ id: 1 }],
        }),
        delete: jest.fn(),
      },
    };
    service.prisma = { $transaction: async (run: any) => run(tx) };
    await expect(service.deleteOrder(2, user.userId)).rejects.toThrow(
      '保留核查凭证',
    );
    expect(tx.order.delete).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'locks only one 395 receipt, partial=%s',
    async (partial) => {
      const f = await fixture();
      const target = partial ? f.supplement : f.initial,
        keep = partial ? f.initial : f.supplement;
      f.body.receiptId = target.id;
      await correctPair(f.db, f.service, user, f.body, f.rows);
      expect(f.decisions.map((d) => [d.receiptId, d.lineKey])).toEqual([
        [keep.id, 'B1'],
        [target.id, null],
      ]);
      expect(f.corrections).toHaveLength(1);
      expect(f.corrections[0]).toMatchObject({
        orderId: target.orderId,
        channel: 'SQB_DUPLICATE_VOID',
        amount: 395,
        refundType: partial ? 'PARTIAL' : 'FULL',
        remainingAmount: partial ? 158 : 0,
        raw: { customerPayout: false, reference: 'paid' },
      });
      expect(f.orders[1].status).toBe(partial ? 'COMPLETED' : 'REFUNDED');
      if (partial) {
        expect(
          f.service.buildSettlementPlanFromOrder.mock.calls[0][0].order
            .settlementBaseAmount,
        ).toBe(158);
        expect(
          f.service.wallet.reverseOrderSettlementEarnings,
        ).not.toHaveBeenCalled();
      } else {
        expect(
          f.db.orderSettlement.update.mock.calls[0][0].data.finalEarnings,
        ).toBe(0);
        expect(f.wallet[0].remark).toContain('旧备注');
      }
      expect(f.logs.map((l) => l.targetId)).toEqual([
        target.orderId,
        keep.orderId,
      ]);
      for (const l of [...f.logs, ...f.wallet]) {
        for (const text of ['FIRST', 'LATER', '395.00', f.body.note])
          expect(l.remark).toContain(text);
      }
      expect(f.events[0]).toMatchObject({
        action: 'duplicate_void',
        operatorId: user.userId,
        version: 1,
      });
      const read = () =>
        reviewedRows(
          matchBills(day, [f.bill], f.pair, f.decisions),
          f.events,
          [],
          f.corrections,
        );
      const rows = read();
      expect(rows.map((r) => r.status)).toEqual(['grouped', 'grouped']);
      expect(rows.reduce((n, r) => n + delta(r), 0)).toBe(-39500);
      expect(rows.reduce((n, r) => n + (r.duplicateAdjustment || 0), 0)).toBe(
        39500,
      );
      expect(openRows(rows)).toHaveLength(0);
      await expect(
        correctPair(f.db, f.service, user, f.body, f.rows),
      ).rejects.toThrow();
      expect(f.corrections).toHaveLength(1);
      f.corrections[0].amount = 394;
      expect(openRows(read())).toHaveLength(2);
    },
  );
  it('requires both permissions, an explicit choice, reason and acknowledgement', async () => {
    const f = await fixture();
    for (const p of user.permissions) {
      expect(canCorrect({ ...user, permissions: [p] })).toBe(false);
      await expect(
        correctPair(
          f.db,
          f.service,
          { ...user, permissions: [p] },
          f.body,
          f.rows,
        ),
      ).rejects.toThrow('权限');
    }
    for (const change of [
      { confirmed: false },
      { receiptId: 'INITIAL:1' },
      { note: ' ' },
      { version: 2 },
      { token: 'stale' },
    ])
      await expect(
        correctPair(f.db, f.service, user, { ...f.body, ...change }, f.rows),
      ).rejects.toThrow();
    expect(f.decisions).toHaveLength(0);
  });
  it.each([
    'amount',
    'customer',
    'project',
    'status',
    'payment',
    'refund',
    'reported',
    'ambiguous',
    'secondBill',
    'newer',
  ])('rejects changed %s before any write', async (key) => {
    const f = await fixture();
    const later = f.orders[1];
    if (key === 'amount') later.paidAmount = 394;
    if (key === 'customer') later.customerGameId = '9999999';
    if (key === 'project') later.projectId = 7;
    if (key === 'status') later.status = 'REFUNDED';
    if (key === 'payment') later.payments.push({ channel: 'SHOUQIANBA_WAP' });
    if (key === 'refund') later.refunds.push({ id: 9 });
    if (key === 'reported') f.events.push({ action: 'reported' });
    if (key === 'ambiguous')
      f.rows.find((r) => r.status === 'offset').status = 'ambiguous';
    if (key === 'secondBill')
      f.rows.push({
        bill: { ...f.bill, key: 'B2', refs: ['second'] },
        status: 'billOnly',
      });
    if (key === 'newer') later.updatedAt = new Date(0);
    await expect(
      correctPair(f.db, f.service, user, f.body, f.rows),
    ).rejects.toThrow();
    expect(f.decisions).toHaveLength(0);
    expect(f.corrections).toHaveLength(0);
  });
  it('reduces recorded income, never counts the correction as money paid to the customer', () => {
    const parts = [395, 395, -395].map((paidAmount, i) => ({
      orderId: i === 0 ? 1 : 2,
      kind: i === 2 ? 'REFUND' : 'INITIAL',
      receiptId: 'R' + i,
      autoSerial: 'O' + i,
      orderSource: 'CUSTOMER_SERVICE_MANUAL',
      paidAmount,
      channel: i === 2 ? 'SQB_DUPLICATE_VOID' : 'MANUAL',
      paymentTime: at(day + ' 12:00:00'),
    }));
    expect(reconcileReceipts(parts).summary).toMatchObject({
      allPaidAmountTotal: 395,
      refundCount: 0,
      cashRefundAmountTotal: 0,
      manualReceiptAmountTotal: 395,
    });
    const month = reconcileMonth(
      '2026-12',
      day,
      parts.map((p) => ({
        day,
        kind: 'income',
        label: '',
        refCode: p.receiptId,
        channel: p.channel,
        cents: p.paidAmount * 100,
      })),
      [{ day, gross: 395, refund: 0, version: 1, note: '' }],
    );
    expect(month[0]).toMatchObject({
      status: 'matched',
      expected: { count: 1, gross: 39500, refund: 0 },
    });
  });
  it('pairs the selected overtime dispatch with a supplement across project IDs after evidence confirmation', async () => {
    const f = await fixture();
    f.orders[1].projectId = 9;
    f.orders[1].status = 'REVIEWED';
    const choice = { ...f.body, peerId: f.initial.id };
    const pair = await duplicatePair(f.db, f.rows, choice);
    expect(pair.warning).toContain('项目不同');
    const body = { ...choice, token: pair.token };
    await expect(
      correctPair(f.db, f.service, user, body, f.rows),
    ).rejects.toThrow('同一次服务');
    expect(f.decisions).toHaveLength(0);
    await correctPair(
      f.db,
      f.service,
      user,
      { ...body, evidenceConfirmed: true },
      f.rows,
    );
    expect(f.decisions[0]).toMatchObject({
      receiptId: f.supplement.id,
      lineKey: f.bill.key,
    });
    expect(f.orders[1].status).toBe('REFUNDED');
    expect(f.orders[0].status).toBe('COMPLETED');
  });
  it('rechecks candidate selection and explains blocked pairs without writing', async () => {
    const f = await fixture();
    const api = new SqbController(f.db, {} as any, f.service);
    jest.spyOn(api as any, 'checked').mockResolvedValue(f.rows);
    const preview = async (peerId: string) =>
      api.duplicateOptions({ user }, { ...f.body, peerId });
    expect((await preview('ORDER:9')).block).toContain('选择');
    f.orders[1].refunds.push({ id: 6 });
    expect((await preview(f.initial.id)).block).toContain('退款');
    expect(f.decisions).toHaveLength(0);
  });
  it('can link an isolated unassigned payment outside the time window only after manual confirmation', async () => {
    const f = await fixture();
    const rows = [
      ...f.pair.map((receipt) => ({ status: 'systemOnly', receipt })),
      { bill: f.bill, status: 'billOnly' },
    ];
    const pair = await duplicatePair(f.db, rows, f.body);
    expect(pair.warning).toContain('付款时间');
    const body = { ...f.body, token: pair.token, evidenceConfirmed: true };
    await correctPair(f.db, f.service, user, body, rows);
    expect(f.corrections).toHaveLength(1);
  });
});

import { OrdersService } from './orders.service';

describe('OrdersService partial refund settlement policy', () => {
  const service = Object.create(OrdersService.prototype) as OrdersService;
  (service as any).systemConfigService = { getJson: jest.fn().mockResolvedValue(null) };
  const settlements = [
    { userId: 11, settlementType: 'REGULAR', calculatedEarnings: 80, finalEarnings: 80 },
    { userId: 12, settlementType: 'REGULAR', calculatedEarnings: 60, finalEarnings: 60 },
    { userId: 11, settlementType: 'CUSTOMER_SERVICE', calculatedEarnings: 2, finalEarnings: 2 },
  ];

  it('keeps all recalculated earnings when players are not liable', () => {
    const result = (service as any).applyPartialRefundLiabilityToSettlements(
      settlements,
      false,
      [11, 12],
      'PARTIAL_REFUND_LIABLE',
    );

    expect(result).toBe(settlements);
    expect(result.map((item: any) => item.finalEarnings)).toEqual([80, 60, 2]);
  });

  it('zeros liable player earnings but preserves non-liable and commission rows', () => {
    const result = (service as any).applyPartialRefundLiabilityToSettlements(
      settlements,
      true,
      [11],
      'PARTIAL_REFUND_LIABLE',
    );

    expect(result).toEqual([
      expect.objectContaining({ userId: 11, finalEarnings: 0, manualAdjustment: -80 }),
      expect.objectContaining({ userId: 12, finalEarnings: 60 }),
      expect.objectContaining({ userId: 11, settlementType: 'CUSTOMER_SERVICE', finalEarnings: 2 }),
    ]);
  });

  it('uses the remaining settlement amount for renewal commission after a refund', async () => {
    await expect(
      (service as any).resolveRenewalBonusRule({
        paidAmount: 288,
        settlementBaseAmount: 188,
        refunds: [{ amount: 100, refundType: 'PARTIAL', staffLiable: false }],
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        baseAmountField: 'settlementBaseAmount',
        baseAmount: 188,
        rate: 0.01,
      }),
    );
  });
});

describe('manual hourly order with a separate supplement', () => {
  function fixture(lockedRefund = 10) {
    const order = {
      id: 8, status: 'COMPLETED_PENDING_CONFIRM', isPaid: true, paidAmount: 160,
      projectSnapshot: { billingMode: 'HOURLY' }, customerUserId: null,
      latestPayment: {id: 1, channel: 'MANUAL_CONFIRMED', status: 'SUCCESS', amount: 100},
      settlements: [], dispatches: [],
    };
    const tx = {
      $queryRaw: jest.fn(),
      orderReceipt:{findMany:jest.fn().mockResolvedValue([])},
      order: { findUnique: async () => order, update: jest.fn() },
      orderRefund: { aggregate: async () => ({_sum: {amount: lockedRefund}}), create: jest.fn(async ({data}: any) => ({...data, id: 33})) },
    };
    const service = Object.assign(Object.create(OrdersService.prototype), {
      prisma: {
        order: tx.order, orderRefund: {aggregate: async () => ({_sum: {amount: 10}})},
        memberPointAccount: {findUnique: jest.fn()}, $transaction: (cb: any) => cb(tx),
      },
      logOrderAction: jest.fn(), getOrderDetail: jest.fn(), rollbackOrderMemberBenefitsTx: jest.fn(),
      reverseMemberBalanceLotsTx: jest.fn(), rebuildPerformanceAndFinanceByOrderId: jest.fn(),
    });
    return {service, tx, order};
  }
  it('counts the supplement and retains the order for the remaining service', async () => {
    const {service, tx} = fixture();
    await service.refundOrder(8, 9, '时长不足', {staffLiable: false, refundAmount: 105.25});
    expect(tx.orderRefund.create).toHaveBeenCalledWith({data: expect.objectContaining({
      amount: 105.25, refundType: 'PARTIAL', status: 'MANUAL_REQUIRED', remainingAmount: 44.75,
    })});
    expect(tx.order.update).toHaveBeenCalledWith({where: {id: 8}, data: {settlementBaseAmount: 44.75}});
  });
  it.each([null, 55])('refunds the remaining 96 after a 96+48 hourly receipt and 48 partial, member %s',async (customerUserId)=>{
    const {service,tx,order}=fixture(48);
    order.customerUserId=customerUserId;
    order.paidAmount=144;
    order.latestPayment.amount=96;
    service.prisma.orderRefund.aggregate=tx.orderRefund.aggregate;
    service.reverseFullRefundTx=jest.fn();
    tx.orderReceipt.findMany.mockResolvedValue([{kind:'INITIAL',amount:96},{kind:'SUPPLEMENT',amount:48}]);
    await service.refundOrder(8,9,'核实退单');
    expect(tx.orderRefund.create).toHaveBeenCalledWith({data:expect.objectContaining({amount:96,refundType:'FULL',remainingAmount:0})});
    expect(service.reverseFullRefundTx).toHaveBeenCalledTimes(1);
  });
  it('rejects an inconsistent receipt under the order lock',async()=>{
    const {service,tx}=fixture();
    tx.orderReceipt.findMany.mockResolvedValue([{kind:'INITIAL',amount:100},{kind:'SUPPLEMENT',amount:50}]);
    await expect(service.refundOrder(8,9)).rejects.toThrow('补收记录不符');
    expect(tx.orderRefund.create).not.toHaveBeenCalled();
  });
  it('rejects concurrent changes and over-refunds', async () => {
    const {service, tx} = fixture(20);
    await expect(service.refundOrder(8, 9, '差额', {staffLiable: false, refundAmount: 10})).rejects.toThrow('已变化');
    await expect(service.refundOrder(8, 9, '差额', {staffLiable: false, refundAmount: 151})).rejects.toThrow('不能超过');
    expect(tx.orderRefund.create).not.toHaveBeenCalled();
  });
});

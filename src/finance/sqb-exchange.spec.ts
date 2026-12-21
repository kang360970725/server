import { SqbController } from './sqb.controller';
import type { Receipt } from './sqb-match';
import type { Bill } from './sqb-import';

const day = '2026-12-18';
const actor = { user: { userId: 7 } };
const date = (t: string) => new Date(day + 'T' + t + '+08:00');
function setup(included = false) {
  const reviews = [],
    events = [];
  const old = {
    id: 1,
    autoSerial: 'OLD',
    customerOriginalIdentifier: 'private-alias',
    status: 'REFUNDED',
    isPaid: true,
    paidAmount: 388,
    paymentTime: date('03:52:17'),
    refunds: [{ id: 8 }],
  };
  const target = {
    id: 2,
    autoSerial: 'NEW',
    customerOriginalIdentifier: 'private-alias',
    status: 'COMPLETED',
    isPaid: true,
    paidAmount: 588,
    paymentTime: date('04:17:04'),
    refunds: [],
  };
  const refund = {
    id: 8,
    channel: 'MANUAL_SHOUQIANBA',
    orderId: 1,
    order: old,
    amount: 388,
    currency: 'CNY',
    status: included ? 'SUCCESS' : 'MANUAL_REQUIRED',
    refundType: 'FULL',
    reason: '换单',
    refundNo: 'R8',
    refundedAt: date('04:15:00'),
  };
  const makeBill = (cents: number, key: string, t: string): Bill => ({
    day,
    cents,
    key,
    refs: [key],
    time: day + ' ' + t,
    fee: 0,
  });
  const lines = [
    makeBill(38800, 'old-flow', '03:59:40'),
    makeBill(20000, 'extra', '04:16:56'),
  ];
  const receipts: Receipt[] = [old, target].map((o) => ({
    kind: 'INITIAL',
    id: 'ORDER:' + o.id,
    orderId: o.id,
    serial: o.autoSerial,
    refs: [],
    staff: '客服',
    cents: o.paidAmount * 100,
    time: day + ' ' + (o === old ? '03:52:17' : '04:17:04'),
    orderStatus: o.status,
  }));
  if (included)
    receipts.push({
      kind: 'REFUND',
      id: 'REFUND:8',
      orderId: 1,
      serial: 'OLD',
      refs: ['R8'],
      staff: '客服',
      cents: -38800,
      time: day + ' 04:15:00',
    });
  const db: any = {
    financeDailyReceipt: { findMany: jest.fn().mockResolvedValue([]) },
    order: {
      findMany: async ({ where }) => (where.id ? [old, target] : []),
      findUnique: async () => target,
    },
    orderDispatch: { findMany: async () => [] },
    orderReceipt: { findMany: async () => [] },
    orderRefund: { findMany: async () => [refund] },
    sqbStatementLine: {
      findMany: async ({ where }) =>
        lines.filter((l) => (where.cents ? l.cents < 0 : l.day === day)),
      groupBy: async () => [],
    },
    sqbReview: {
      findMany: async () => reviews,
      findFirst: async () => null,
      createMany: jest.fn(async ({ data }) =>
        reviews.push(...data.map((r, i) => ({ ...r, id: i + 1 }))),
      ),
    },
    sqbFollowUp: {
      findMany: async ({ where }) =>
        events.filter((e) => where.action.in?.includes(e.action)),
      create: async ({ data }) => events.push(data),
    },
    $transaction: jest.fn((fn) => fn(db)),
  };
  const c = new SqbController(db, {} as any);
  jest.spyOn(c as any, 'receipts').mockResolvedValue(receipts);
  const card = async () =>
    (await c.analysis({ day })).cards.find((x) => x.kind === 'exchange');
  const input = async () => ({
    day,
    id: (await card()).id,
    originalSerial: 'OLD',
    originalReference: 'old-flow',
    transferConfirmed: true,
    references: ['extra'],
    note: '核对过两笔凭证和换单说明',
  });
  return {
    c,
    card,
    input,
    db,
    events,
    reviews,
    lines,
    refund,
    target,
    receipts,
  };
}

describe('replacement order checks', () => {
  it('keeps the raw Dec 18 shortage and explains it only after explicit review', async () => {
    const { c, input, card, db, events, reviews, refund } = setup();
    expect(await card()).toMatchObject({
      kind: 'exchange',
      confirmable: true,
      difference: -38800,
      exchange: {
        included: false,
        state: 'MANUAL_REQUIRED',
        payment: { key: 'old-flow' },
        evidence: expect.stringContaining('8 秒'),
      },
    });
    expect(JSON.stringify(await card())).not.toContain('private-alias');
    const before = await c.analysis({ day });
    expect(before.negative + before.positive).toBe(-38800);
    expect(before.cards.some((x) => x.kind === 'short')).toBe(false);
    expect(reviews).toHaveLength(0);
    const body = await input();
    for (const patch of [
      { transferConfirmed: false },
      { originalSerial: 'WRONG' },
      { originalReference: 'extra' },
      { references: ['old-flow'] },
      { note: '' },
    ])
      await expect(
        c.confirmGroup(actor, { ...body, ...patch }),
      ).rejects.toThrow();
    expect(db.$transaction).not.toHaveBeenCalled();
    await c.confirmGroup(actor, body);
    expect(events[0].snapshot).toMatchObject({
      kind: 'exchange',
      transferConfirmed: true,
    });
    expect(events[0].caseId).toBe('bundle:exchange:REFUND:8');
    expect(reviews.filter((r) => r.receiptId === 'REFUND:8')).toHaveLength(0);
    const result = await c.list({ day });
    expect(result).toMatchObject({
      count: 2,
      difference: -38800,
      gross: 58800,
    });
    expect(result.rows).toHaveLength(3);
    expect(result.rows.every((r) => r.status === 'grouped')).toBe(true);
    expect(
      result.rows
        .map((r) => r.exchangeAdjustment || 0)
        .reduce((a, b) => a + b, 0),
    ).toBe(38800);
    expect(await c.analysis({ day })).toMatchObject({
      negative: 0,
      positive: 0,
      difference: -38800,
    });
    await expect(c.confirmGroup(actor, body)).rejects.toThrow();
    expect(refund.status).toBe('MANUAL_REQUIRED');
    refund.status = 'SUCCESS';
    const stale = await c.list({ day });
    expect(stale.rows.some((r) => r.exchangeStale)).toBe(true);
    expect(stale.rows.some((r) => r.exchangeAdjustment)).toBe(false);
    const after = await c.analysis({ day });
    expect(after.negative + after.positive).toBe(-38800);
  });
  it('replays the residual amounts without writing orders or treating the separate hourly payment as the replacement', async () => {
    const { c, input, receipts, lines } = setup();
    receipts.push(
      {
        ...receipts[1],
        kind: 'SUPPLEMENT',
        id: 'SUPPLEMENT:3',
        orderId: 3,
        cents: 39500,
        time: day + ' 15:29:51',
      },
      {
        ...receipts[1],
        id: 'ORDER:4',
        orderId: 4,
        cents: 32000,
        time: day + ' 22:00:06',
      },
      {
        ...receipts[1],
        id: 'ORDER:5',
        orderId: 5,
        cents: 50400,
        time: day + ' 22:00:20',
      },
    );
    lines.push({
      ...lines[1],
      key: 'other',
      refs: ['other'],
      cents: 84000,
      time: day + ' 21:42:19',
    });
    expect(await c.list({ day })).toMatchObject({
      difference: -76700,
      remainingDifference: -76700,
      exchangeAdjustment: 0,
    });
    await c.confirmGroup(actor, await input());
    expect(await c.list({ day })).toMatchObject({
      difference: -76700,
      remainingDifference: -37900,
      exchangeAdjustment: 38800,
    });
    const result = await c.analysis({ day });
    expect(result.negative + result.positive).toBe(-37900);
  });
  it('revokes the adjustment on a change to the replacement customer', async () => {
    const { c, input, target } = setup();
    await c.confirmGroup(actor, await input());
    target.customerOriginalIdentifier = 'unrelated';
    expect(await c.list({ day })).toMatchObject({
      exchangeAdjustment: 0,
      remainingDifference: -38800,
    });
  });
  it('never counts an already posted negative refund twice', async () => {
    const { c, card, input } = setup(true);
    expect((await c.analysis({ day })).cards.map((x) => x.kind)).toEqual([
      'exchange',
    ]);
    expect(await card()).toMatchObject({
      confirmable: true,
      difference: 0,
      exchange: { included: true },
    });
    await c.confirmGroup(actor, await input());
    const data = await c.list({ day });
    expect(
      data.rows.every((r) => r.status === 'grouped' && !r.exchangeAdjustment),
    ).toBe(true);
    expect(data).toMatchObject({ difference: 0 });
  });
  it('rechecks the original payment for a linked later reversal', async () => {
    const { c, input, lines } = setup();
    await c.confirmGroup(actor, await input());
    lines.push({
      ...lines[0],
      day: '2026-12-19',
      key: 'refund',
      refs: ['old-flow'],
      cents: -500,
    });
    expect((await c.list({ day })).rows.some((r) => r.exchangeStale)).toBe(
      true,
    );
  });
  it('rejects a changed customer, incorrect top-up, other channel payout or refund in SQB', async () => {
    const { c, card, input, lines, target, refund } = setup();
    const body = await input();
    target.customerOriginalIdentifier = 'other';
    expect(await card()).toBeUndefined();
    target.customerOriginalIdentifier = 'private-alias';
    lines[1].cents++;
    expect(await card()).toBeUndefined();
    lines[1].cents--;
    refund.reason = '已退给客户';
    expect((await card()).confirmable).toBe(false);
    refund.reason = '';
    lines.push({
      ...lines[0],
      key: 'negative',
      refs: ['external'],
      cents: -38800,
    });
    expect((await card()).confirmable).toBe(false);
    await expect(c.confirmGroup(actor, body)).rejects.toThrow();
  });
  it.each([false, true])(
    'loads a stored original payment from another month and retains both trading days (refund posted %s)',
    async (posted) => {
      const f = setup(posted);
      const before = '2026-11-24';
      f.refund.order.paymentTime = new Date(before + 'T03:52:17+08:00');
      f.refund.refundedAt = new Date(before + 'T04:15:00+08:00');
      f.receipts[0].time = before + ' 03:52:17';
      if (posted) f.receipts[2].time = before + ' 04:15:00';
      f.lines[0].day = before;
      f.lines[0].time = before + ' 03:59:40';
      f.db.sqbStatementLine.findMany = async ({ where }) =>
        f.lines.filter((l) =>
          where.cents ? l.cents < 0 : l.day === where.day,
        );
      f.db.sqbReview.findMany = async ({ where }) =>
        f.reviews.filter((r) => r.day === where.day);
      f.db.sqbFollowUp.findMany = async ({ where }) =>
        f.events.filter(
          (e) =>
            where.action.in?.includes(e.action) &&
            where.OR.some(
              (d) => d.day === e.day || (d.paidDay && d.paidDay === e.paidDay),
            ),
        );
      const stored = f.lines.shift();
      expect(await f.card()).toMatchObject({
        confirmable: false,
        exchange: { historyDay: before, missingStatement: true },
      });
      expect(f.reviews).toHaveLength(0);
      f.db.financeDailyReceipt.findMany.mockResolvedValueOnce([
        { day: before },
      ]);
      expect(await f.card()).toMatchObject({
        confirmable: false,
        exchange: { historyDay: before, missingStatement: false },
      });
      f.lines.unshift(stored);
      expect(await f.card()).toMatchObject({
        confirmable: true,
        exchange: { payment: { day: before, refs: ['old-flow'] } },
      });
      const body = await f.input();
      await f.c.confirmGroup(actor, body);
      expect(f.reviews.find((r) => r.lineKey === 'old-flow').day).toBe(before);
      expect(f.reviews.find((r) => r.lineKey === 'extra').day).toBe(day);
      expect(await f.c.list({ day })).toMatchObject({
        difference: -38800,
        exchangeAdjustment: 38800,
        remainingDifference: 0,
        gross: 20000,
      });
      expect(await f.c.list({ day: before })).toMatchObject({
        difference: posted ? 38800 : 0,
        exchangeAdjustment: posted ? -38800 : 0,
        remainingDifference: 0,
        gross: 38800,
      });
      await expect(f.c.confirmGroup(actor, body)).rejects.toThrow();
      f.lines[0].refs = ['changed'];
      expect(await f.c.list({ day })).toMatchObject({
        exchangeAdjustment: 0,
        remainingDifference: -38800,
      });
      if (posted)
        expect(await f.c.list({ day: before })).toMatchObject({
          exchangeAdjustment: 0,
          remainingDifference: 38800,
        });
    },
  );

  it('can apply a same-value stored order without inventing a top-up', async () => {
    const f = setup();
    f.lines.pop();
    f.receipts[1].cents = 38800;
    f.target.paidAmount = 388;
    const card = await f.card();
    expect(card.bills).toHaveLength(0);
    expect(card.confirmable).toBe(true);
    const body = await f.input();
    await expect(f.c.confirmGroup(actor, body)).rejects.toThrow();
    await f.c.confirmGroup(actor, { ...body, references: [] });
    expect(await f.c.list({ day })).toMatchObject({
      count: 1,
      gross: 38800,
      remainingDifference: 0,
    });
  });
});

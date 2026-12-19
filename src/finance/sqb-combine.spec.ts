import { SqbController } from './sqb.controller';
import { manualCombine, verifyMergeOrders } from './sqb-combine';
import { identity, type Row } from './sqb-follow';

const day = '2025-12-18';
const actor = { user: { userId: 4 } };
const rows: Row[] = [1, 2, 3, 4].map((id) => ({
  status: 'systemOnly',
  receipt: {
    id: 'ORDER:' + id,
    orderId: id,
    kind: 'INITIAL',
    serial: 'serial-' + id,
    time: day + ' 0' + id + ':00:00',
    cents: 1000 * id,
    staff: '客服',
    refs: [],
  },
}));
const line = {
  key: 'combined',
  day,
  refs: ['00123', 'alternate'],
  cents: 10000,
  time: day + ' 18:00:00',
  fee: 0,
};
const free: Row = { bill: line, status: 'billOnly' };
const input = {
  day,
  receiptIds: rows.map((r) => r.receipt.id),
  lineKey: line.key,
  references: [line.refs[0]],
  note: '已核实付款凭证覆盖四单',
};

function setup() {
  const reviews = [],
    events = [];
  const orders = rows.map(({ receipt: r }) => ({
    id: r.orderId,
    paymentTime: new Date(r.time.replace(' ', 'T') + '+08:00'),
    paidAmount: r.cents / 100,
  }));
  const db: any = {
    order: {
      findMany: jest.fn(async ({ where }) => (where.id ? orders : [])),
    },
    orderReceipt: { findMany: jest.fn().mockResolvedValue([]) },
    orderDispatch: { findMany: async () => [] },
    sqbStatementLine: { findMany: async () => [line] },
    sqbReview: {
      findFirst: jest.fn(),
      findMany: async () => reviews,
      createMany: jest.fn(async ({ data }) =>
        reviews.push(...data.map((r, i) => ({ id: i + 1, ...r }))),
      ),
    },
    sqbFollowUp: {
      findMany: jest.fn(async ({ where }) =>
        events.filter((e) =>
          typeof where.action === 'string'
            ? e.action === where.action
            : where.action.in.includes(e.action),
        ),
      ),
      create: jest.fn(async ({ data }) => events.push(data)),
    },
    $transaction: jest.fn((fn) => fn(db)),
  };
  const c = new SqbController(db, {} as any);
  jest
    .spyOn(c as any, 'receipts')
    .mockResolvedValue(rows.map((r) => r.receipt));
  return { c, db, orders, events, reviews };
}

describe('manual combined payment', () => {
  it('handles more than three orders, keeps the signed totals, and links all members after reload', async () => {
    const { c, db, reviews, events } = setup();
    expect((await c.list({ day })).rows).toHaveLength(5);
    expect(reviews).toHaveLength(0);
    await c.confirmGroup(actor, input);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'Serializable',
    });
    expect(reviews).toHaveLength(5);
    expect(events).toMatchObject([
      {
        action: 'bundle',
        operatorId: 4,
        note: input.note,
        snapshot: { kind: 'manualCombine' },
      },
    ]);
    const result = await c.list({ day });
    expect(result).toMatchObject({ difference: 0, gross: 10000, count: 1 });
    for (const row of result.rows)
      expect(row).toMatchObject({
        status: 'grouped',
        groupId: events[0].caseId,
        groupKind: 'manualCombine',
        decision: { reason: expect.stringContaining(input.note) },
      });
    await expect(c.confirmGroup(actor, input)).rejects.toThrow('占用');
    await expect(
      c.review(actor, { day, undo: 1, reason: '撤销' }),
    ).rejects.toThrow('不可单笔撤销');
    expect(db.sqbReview.createMany).toHaveBeenCalledTimes(1);
  });

  it('checks first payments and supplements against snapshots, not the updated order total', async () => {
    const { db, orders } = setup();
    const first = { ...rows[0].receipt, id: 'INITIAL:1' };
    const supplement = {
      ...first,
      id: 'SUPPLEMENT:1:3000',
      kind: 'SUPPLEMENT',
      cents: 2000,
    };
    orders[0].paidAmount = 30;
    db.orderReceipt.findMany.mockResolvedValue(
      [first, supplement].map((r) => ({
        receiptKey: r.id,
        amount: r.cents / 100,
        paidAt: orders[0].paymentTime,
      })),
    );
    await verifyMergeOrders(db, [first, supplement, rows[1].receipt]);
    await expect(verifyMergeOrders(db, [rows[0].receipt])).rejects.toThrow(
      '已变化',
    );
  });

  it('rejects duplicate, unequal, occupied, refund and cross-day rows', () => {
    const merge = (group: Row[], payment = free, ids = input.receiptIds) =>
      manualCombine(day, [...group, payment], ids, line.key);
    expect(() => merge(rows, free, ['ORDER:1', 'ORDER:1'])).toThrow();
    expect(() => merge(rows, free, input.receiptIds.slice(0, 3))).toThrow(
      '金额',
    );
    expect(() => merge(rows, { ...free, status: 'offset' })).toThrow('占用');
    expect(() =>
      merge(rows, { ...free, bill: { ...line, day: '2025-12-19' } }),
    ).toThrow('占用');
    expect(() =>
      merge([
        ...rows.slice(1),
        { ...rows[0], receipt: { ...rows[0].receipt, kind: 'REFUND' } },
      ]),
    ).toThrow('占用');
    expect(() =>
      merge(rows.map((r) => ({ ...r, receipt: { ...r.receipt, orderId: 1 } }))),
    ).toThrow('不同的订单');
  });

  it('rejects conflicting modes, missing notes, and a secondary or wrong voucher number', async () => {
    const { c, db } = setup();
    for (const patch of [
      { id: 'another' },
      { note: '  ' },
      { references: ['alternate'] },
      { references: ['123'] },
      { references: [] },
    ])
      await expect(
        c.confirmGroup(actor, { ...input, ...patch }),
      ).rejects.toThrow();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('displays and enforces recovery locks for both the order and the payment', async () => {
    const { c, db, events } = setup();
    events.push(
      { action: 'reported', caseId: identity(day, rows[0]) },
      {
        action: 'reported',
        caseId: 'prior',
        paidDay: day,
        reference: 'alternate',
      },
    );
    expect(
      (await c.list({ day })).rows.filter((r) => r.mergeLocked),
    ).toHaveLength(2);
    await expect(c.confirmGroup(actor, input)).rejects.toThrow('补收');
    expect(db.sqbReview.createMany).not.toHaveBeenCalled();
  });

  it('refuses recovery claims racing with a completed merge', async () => {
    const { c, db } = setup();
    db.sqbFollowUp.findFirst = jest.fn();
    db.sqbReview.findFirst.mockResolvedValue({ id: 1 });
    await expect(
      c.follow(actor, {
        day,
        caseId: identity(day, rows[0]),
        version: 0,
        action: 'reported',
        paidDay: '2025-12-19',
        reference: '00123',
        note: '顾客称次日已补收',
      }),
    ).rejects.toThrow('已核验');
    expect(db.sqbReview.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { receiptId: { in: ['ORDER:1', 'INITIAL:1'] } },
          { lineKey: { in: [line.key] } },
        ],
      },
      select: { id: true },
    });
  });

  it('rechecks stale order amounts and catches concurrent claims without writing an audit record', async () => {
    const { c, db, orders } = setup();
    orders[0].paidAmount++;
    await expect(c.confirmGroup(actor, input)).rejects.toThrow('已变化');
    orders[0].paidAmount--;
    db.sqbReview.findFirst.mockResolvedValueOnce({ id: 1 });
    await expect(c.confirmGroup(actor, input)).rejects.toThrow('其他人');
    for (const code of ['P2002', 'P2034']) {
      db.sqbReview.createMany.mockRejectedValueOnce({ code });
      await expect(c.confirmGroup(actor, input)).rejects.toThrow('其他人');
    }
    expect(db.sqbFollowUp.create).not.toHaveBeenCalled();
  });
});

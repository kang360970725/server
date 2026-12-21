import { analyse } from './sqb-analysis';
import { balanceOptions, postBalance } from './sqb-balance';
import { identity, type Row } from './sqb-follow';

const day = '2026-12-18';
const csr = { userId: 5, permissions: ['finance:expense:manage'] };
const finance = {
  userId: 6,
  permissions: [...csr.permissions, 'users:member:recharge:button'],
};
const time = (s: string) => new Date(day + 'T' + s + '+08:00');
function setup() {
  const meta = [320, 504].map((paidAmount, i) => ({
    id: i + 1,
    autoSerial: 'O' + i,
    customerGameId: '12345678',
    isPaid: true,
    projectSnapshot: {},
    status: 'COMPLETED',
    refunds: [],
    paidAmount,
    paymentTime: time(i ? '22:00:20' : '22:00:06'),
    openedAt: time('13:59:53'),
    updatedAt: time('22:00:21'),
  }));
  const bill = {
    key: '1'.repeat(64),
    day,
    time: day + ' 21:42:19',
    refs: ['TEST-PAY-840'],
    cents: 84000,
    fee: 0,
  };
  const rows: Row[] = [
    { bill, status: 'billOnly' },
    ...meta.map((o, i) => ({
      status: 'systemOnly',
      receipt: {
        id: 'ORDER:' + o.id,
        orderId: o.id,
        serial: o.autoSerial,
        kind: 'INITIAL',
        time: day + (i ? ' 22:00:20' : ' 22:00:06'),
        refs: [],
        staff: 'test',
        cents: o.paidAmount * 100,
      },
    })),
  ];
  const card = analyse(day, rows, meta).cards.find((c) => c.kind === 'combine');
  const body = {
    day,
    caseId: identity(day, rows[0]),
    version: 0,
    cardId: card.id,
    mode: 'credit' as const,
    reference: bill.refs[0],
    confirmed: true,
    note: '客户确认',
  };
  const profile = {
    userId: 9,
    memberCode: 'M99',
    user: {
      phone: '12345678901',
      name: '测试会员',
      status: 'ACTIVE',
      userType: 'REGISTERED_USER',
    },
  };
  const db: any = {
    order: { findMany: async () => meta },
    orderDispatch: { findMany: async () => [] },
    orderReceipt: { findMany: async () => [] },
    sqbStatementLine: { findFirst: jest.fn() },
    sqbFollowUp: { findFirst: jest.fn(), create: jest.fn() },
    sqbReview: { findFirst: jest.fn(), createMany: jest.fn() },
    memberProfile: { findUnique: jest.fn().mockResolvedValue(profile) },
    memberGameCard: { findMany: jest.fn().mockResolvedValue([{ userId: 9 }]) },
    userLog: { create: jest.fn() },
  };
  const svc: any = {
    creditSqbBalanceTx: jest.fn().mockResolvedValue({ rechargeNo: 'RC-TEST' }),
  };
  return { db, rows, meta, body, bill, svc, profile };
}
it('limits a confirmed 840 receipt to 16 of principal and reserves both orders', async () => {
  const { db, rows, body, svc } = setup();
  const plan = await balanceOptions(db, rows, finance, body);
  expect(plan).toMatchObject({ cents: 1600, member: { memberCode: 'M99' } });
  const request = { ...body, token: plan.token, cents: 84000, userId: 1 };
  await postBalance(db, svc, rows, finance, request);
  expect(svc.creditSqbBalanceTx).toHaveBeenCalledWith(
    db,
    expect.objectContaining({
      userId: 9,
      cents: 1600,
      operatorId: 6,
      receivedAt: time('21:42:19'),
    }),
  );
  expect(db.sqbReview.createMany.mock.calls[0][0].data).toHaveLength(4);
  expect(db.userLog.create).toHaveBeenCalledTimes(3);
});
it('a note does not credit the wallet or expose the member to an operator without recharge access', async () => {
  const { db, rows, body, svc } = setup();
  const plan = await balanceOptions(db, rows, csr, body);
  expect(plan.member).toBeUndefined();
  expect(db.memberProfile.findUnique).not.toHaveBeenCalled();
  await expect(
    postBalance(db, svc, rows, csr, { ...body, token: plan.token }),
  ).rejects.toThrow('权限');
  await postBalance(db, svc, rows, csr, {
    ...body,
    mode: 'note',
    token: plan.token,
  });
  expect(svc.creditSqbBalanceTx).not.toHaveBeenCalled();
  expect(db.sqbFollowUp.create.mock.calls[1][0].data).toMatchObject({
    action: 'balance_note',
    snapshot: { balance: { gameId: '12345678', cents: 1600 } },
  });
});
it.each([
  'cashReturned',
  'alreadyRecharged',
  'member',
  'frozen',
  'accountConflict',
  'reference',
  'confirmation',
  'version',
  'otherCustomer',
  'amount',
  'reported',
  'review',
  'permission',
  'evidence',
  'note',
])('rejects %s changes before making a posting', async (scenario) => {
  const { db, rows, body, svc, meta, profile } = setup();
  const plan = await balanceOptions(db, rows, finance, body);
  const post = { ...body, token: plan.token };
  if (scenario === 'cashReturned')
    db.sqbStatementLine.findFirst.mockResolvedValue({ key: 'returned' });
  if (scenario === 'alreadyRecharged')
    rows.push({
      status: 'systemOnly',
      receipt: {
        id: 'RECHARGE:1',
        kind: 'RECHARGE',
        cents: 1600,
        serial: 'R',
        time: day + ' 22:00:00',
        staff: 'user',
        refs: [],
      },
    });
  if (scenario === 'member') profile.userId = 3;
  if (scenario === 'frozen') profile.user.status = 'FROZEN';
  if (scenario === 'accountConflict')
    db.memberGameCard.findMany.mockResolvedValue([
      { userId: 5 },
      { userId: 9 },
    ]);
  if (scenario === 'reference') post.reference = 'not-this-bill';
  if (scenario === 'confirmation') post.confirmed = false;
  if (scenario === 'version') post.version = 1;
  if (scenario === 'otherCustomer') meta[1].customerGameId = '9999999';
  if (scenario === 'amount') meta[0].paidAmount++;
  if (scenario === 'reported')
    db.sqbFollowUp.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ action: 'reported' });
  if (scenario === 'review')
    db.sqbReview.findFirst.mockResolvedValue({ id: 99 });
  if (scenario === 'evidence') rows[0].bill.cents += 100;
  if (scenario === 'note') post.note = ' ';
  await expect(
    postBalance(
      db,
      svc,
      rows,
      scenario === 'permission'
        ? { userId: 5, permissions: ['users:member:recharge:button'] }
        : finance,
      post,
    ),
  ).rejects.toThrow();
  expect(svc.creditSqbBalanceTx).not.toHaveBeenCalled();
  expect(db.sqbFollowUp.create).not.toHaveBeenCalled();
  expect(db.sqbReview.createMany).not.toHaveBeenCalled();
});

it('blocks unallocated receipts with stale evidence, an existing recharge or an attempted change of purpose', async () => {
  const { db, svc, bill, body, rows } = setup();
  const previous = {
    version: 1,
    action: 'investigate',
    reference: '认领待核 · 其他收入',
    snapshot: { bill },
  };
  const input = { ...body, version: 1 };
  const only = [rows[0]];
  db.sqbFollowUp.findFirst.mockResolvedValueOnce({
    ...previous,
    snapshot: { bill: { ...bill, cents: 99 } },
  });
  await expect(balanceOptions(db, only, finance, input)).rejects.toThrow(
    '变化',
  );
  db.sqbFollowUp.findFirst.mockResolvedValueOnce(previous);
  await expect(
    balanceOptions(
      db,
      [
        ...only,
        {
          ...rows[1],
          receipt: { ...rows[1].receipt, cents: bill.cents, kind: 'RECHARGE' },
        },
      ],
      finance,
      input,
    ),
  ).rejects.toThrow('同额');
  db.sqbFollowUp.findFirst.mockResolvedValueOnce(previous);
  const plan = await balanceOptions(db, only, finance, input);
  db.sqbFollowUp.findFirst.mockResolvedValueOnce(previous);
  await expect(
    postBalance(db, svc, only, finance, { ...input, token: plan.token }),
  ).rejects.toThrow('变化');
  expect(svc.creditSqbBalanceTx).not.toHaveBeenCalled();
  expect(db.sqbReview.createMany).not.toHaveBeenCalled();
});

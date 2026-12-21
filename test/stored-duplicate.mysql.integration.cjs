// Run from the server root with node -r ts-node/register/transpile-only.
// Use a fresh, disposable sqb_balance_test schema on a local temporary socket.
// This script neither resets a database nor contacts an external payment service.
const assert = require('node:assert/strict');
const { createHash } = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { WalletService } = require('../src/wallet/wallet.service');
const {
  MemberBenefitsService,
} = require('../src/member/member-benefits.service');
const {
  SystemConfigService,
} = require('../src/system-config/system-config.service');
const { MemberService } = require('../src/member/member.service');
const { FinanceService } = require('../src/finance/finance.service');
const { SqbController } = require('../src/finance/sqb.controller');
const { buildReport } = require('../src/finance/operations-report');
const { identity } = require('../src/finance/sqb-follow');
const url = new URL(process.env.DATABASE_URL || 'file:///missing');
assert.equal(url.protocol, 'mysql:');
assert.equal(url.host, 'localhost');
assert.equal(url.pathname, '/sqb_balance_test');
assert.match(
  url.searchParams.get('socket') || '',
  /^\/(private\/)?tmp\/bc-overpay\.[a-zA-Z0-9]+\/db\.sock$/,
);
const db = new PrismaClient();
const wallet = new WalletService(db);
const member = new MemberService(
  db,
  wallet,
  {},
  new SystemConfigService(db),
  new MemberBenefitsService(db),
);
const finance = new FinanceService(db);
const api = new SqbController(db, finance, undefined, member);
const { OrdersService } = require('../src/orders/orders.service');
const {
  StoredValueController,
} = require('../src/finance/stored-value.controller');
const orders = new OrdersService(
  db,
  wallet,
  {},
  {},
  {},
  { getJson: async () => null },
  { getConfig: async () => ({}), resolveMatchedRule: () => ({}) },
  {},
  {},
  {},
);
const stored = new StoredValueController(db, orders);
async function run() {
  const day = '2024-12-14';
  const user = async (name, userType) =>
    db.user.create({
      data: { phone: 'dup-' + name, password: 'test-only', name, userType },
    });
  const staff = await user('staff', 'SUPER_ADMIN'),
    customer = await user('member', 'REGISTERED_USER');
  const req = { user: { userId: staff.id, userType: 'SUPER_ADMIN' } };
  const userId = customer.id;
  await db.memberProfile.create({
    data: {
      userId,
      memberCode: 'SV' + userId,
      totalConsumeAmount: 384,
      levelCode: 'V0',
    },
  });
  await db.walletAccount.create({ data: { userId, availableBalance: 10 } });
  await db.walletAccount.create({
    data: {
      userId: staff.id,
      availableBalance: 207.2,
      frozenBalance: 103.6,
      earningFrozenBalance: 103.6,
    },
  });
  const project = await db.gameProject.create({
    data: {
      name: 'check',
      price: 128,
      type: 'EXPERIENCE',
      billingMode: 'HOURLY',
    },
  });
  const lot = await db.memberBalanceLot.create({
    data: { userId, principalInitial: 300, bonusInitial: 84 },
  });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const time = new Date(day + 'T19:4' + (5 + i) + ':00+08:00');
    const o = await db.order.create({
      data: {
        autoSerial: 'SV-TEST-' + i,
        openedAt: time,
        receivableAmount: 128,
        paidAmount: 128,
        settlementBaseAmount: 128,
        projectId: project.id,
        projectSnapshot: {
          name: 'check',
          type: 'EXPERIENCE',
          billingMode: 'HOURLY',
          price: 128,
        },
        status: 'COMPLETED',
        isPaid: true,
        paymentTime: time,
        customerGameId: '11122233',
        orderSource: 'CUSTOMER_SERVICE_MANUAL',
        dispatcherId: staff.id,
        customerUserId: userId,
        balanceSettlementMode: 'RESERVE_CAPTURE',
        balanceReservationStatus: 'SETTLED',
        balanceCapturedAmount: 128,
      },
    });
    const orderId = o.id;
    ids.push(orderId);
    await db.memberOrderBalanceReservation.create({
      data: {
        orderId,
        reservationNo: 'TEST' + i,
        userId,
        reservedAmount: 128,
        capturedAmount: 128,
        status: 'SETTLED',
      },
    });
    const payment = await db.orderPayment.create({
      data: {
        orderId,
        paymentNo: 'SV-' + i,
        channel: 'BALANCE',
        status: 'SUCCESS',
        amount: 128,
        paidAt: time,
      },
    });
    await db.order.update({
      where: { id: orderId },
      data: { latestPaymentId: payment.id, payStatus: 'SUCCESS' },
    });
    await db.memberBalanceLotUsage.create({
      data: {
        lotId: lot.id,
        userId,
        sourceType: 'ORDER_PAYMENT',
        sourceId: payment.id,
        principalAmount: 100,
        bonusAmount: 28,
      },
    });
    await db.walletTransaction.create({
      data: {
        userId,
        orderId,
        direction: 'OUT',
        amount: 128,
        status: 'AVAILABLE',
        bizType: 'MEMBER_ORDER_CONSUME',
        sourceType: 'ORDER_PAYMENT_BALANCE',
        sourceId: payment.id,
        remark: '实扣',
      },
    });
    const d = await db.orderDispatch.create({
      data: {
        orderId,
        round: 1,
        status: 'COMPLETED',
        assignedAt: time,
        acceptedAllAt: time,
        completedAt: new Date(+time + [9, 7, 3149][i] * 1000),
        participants: { create: [{ userId: staff.id, acceptedAt: time }] },
      },
    });
    const s = await db.orderSettlement.create({
      data: {
        orderId,
        dispatchId: d.id,
        userId: staff.id,
        settlementBatchId: 'batch' + i,
        settlementType: 'EXPERIENCE',
        finalEarnings: 103.6,
        calculatedEarnings: 103.6,
      },
    });
    const e = await db.walletTransaction.create({
      data: {
        userId: staff.id,
        orderId,
        settlementId: s.id,
        direction: 'IN',
        amount: 103.6,
        status: i ? 'AVAILABLE' : 'FROZEN',
        bizType: 'SETTLEMENT_EARNING',
        sourceType: 'ORDER_SETTLEMENT',
        sourceId: s.id,
      },
    });
    if (!i)
      await db.walletHold.create({
        data: {
          earningTxId: e.id,
          userId: staff.id,
          amount: 103.6,
          unlockAt: new Date(+time + 86400000),
        },
      });
  }
  const list = () => stored.list(req, { day });
  const input = {
    day,
    id: ids[0],
    keepId: ids[2],
    token: (await list()).groups[0].token,
    note: '核验重复记录',
    confirmed: true,
  };
  const refund = (values = {}) => stored.refund(req, { ...input, ...values });
  await assert.rejects(refund({ confirmed: false }));
  await assert.rejects(refund({ id: ids[2], keepId: ids[0] }));
  await assert.rejects(
    stored.refund(
      {
        user: {
          userId: staff.id,
          permissions: ['wallet:transactions:page', 'finance:expense:manage'],
        },
      },
      input,
    ),
    /退款权限/,
  );
  const log = orders.logOrderAction;
  orders.logOrderAction = async () => {
    throw Error('ROLLBACK_TEST');
  };
  try {
    await assert.rejects(refund(), /ROLLBACK_TEST/);
  } finally {
    orders.logOrderAction = log;
  }
  const balance = async (id) =>
    Number(
      (await db.walletAccount.findUnique({ where: { userId: id } }))
        .availableBalance,
    );
  assert.equal(await balance(userId), 10);
  assert.equal(await db.orderRefund.count(), 0);
  const results = await Promise.allSettled([refund(), refund()]);
  assert.equal(
    results.filter((r) => r.status === 'fulfilled').length,
    1,
    JSON.stringify(results),
  );
  assert.equal(await balance(userId), 138);
  assert.equal((await db.walletHold.findFirst()).status, 'CANCELLED');
  await assert.rejects(refund({ id: ids[1] }));
  await refund({ id: ids[1], token: (await list()).groups[0].token });
  const report = await list();
  assert.equal(report.groups.length, 0);
  assert.deepEqual(
    report.items.map((o) => [o.net, o.service, o.issues.length]),
    [
      [0, 0, 0],
      [0, 0, 0],
      [12800, 10360, 0],
    ],
  );
  assert.equal(await balance(userId), 266);
  assert.equal(await balance(staff.id), 103.6);
  const restored = await db.memberBalanceLot.findUnique({
    where: { id: lot.id },
  });
  assert.deepEqual(
    [Number(restored.principalRemaining), Number(restored.bonusRemaining)],
    [200, 56],
  );
  assert.equal(
    await db.userLog.count({
      where: {
        targetType: 'ORDER',
        action: 'STORED_DUPLICATE_KEEP',
        targetId: ids[2],
      },
    }),
    2,
  );
  for (const e of await db.walletTransaction.findMany({
    where: { orderId: { in: ids.slice(0, 2) } },
  }))
    assert.match(e.remark, /核验重复记录/);
  console.log(
    'PASS: stored duplicate x2, permissions, rollback, race, stale, member lots, frozen and available earnings, audit',
  );
}
async function claims() {
  const user = await db.user.create({
    data: { phone: 'sqb-claim', password: 'test', name: 'Customer' },
  });
  const memberCode = 'C' + user.id;
  await db.memberProfile.create({ data: { userId: user.id, memberCode } });
  const req = { user: { userId: user.id, userType: 'SUPER_ADMIN' } };
  for (const [i, claim, mode] of [
    [1, '其他收入', 'income'],
    [2, '会员充值', 'credit'],
    [3, '预存款', 'note'],
  ]) {
    const day = '2024-11-0' + i;
    const reference = 'CLAIM-' + day;
    const bill = await db.sqbStatementLine.create({
      data: {
        day,
        key: createHash('sha256').update(day).digest('hex'),
        cents: 100000,
        time: day + ' 18:48:40',
        refs: [reference],
        operatorId: user.id,
      },
    });
    const base = { day, caseId: identity(day, { bill }), version: 0 };
    assert.equal((await api.list({ day })).difference, 100000);
    await api.follow(req, {
      ...base,
      action: 'investigate',
      claim,
      note: '测试凭证',
    });
    assert.equal((await api.list({ day })).remainingDifference, 100000);
    for (const actual of mode === 'note' ? ['note', 'credit'] : [mode]) {
      base.version++;
      const input = {
        ...base,
        memberCode: actual === 'credit' ? memberCode : '',
      };
      const plan = await api.balancePreview(req, input);
      assert.equal(plan.cents, 100000, JSON.stringify(plan));
      const post = {
        ...input,
        token: plan.token,
        reference,
        note: '测试核实',
        confirmed: true,
        mode: actual,
      };
      await assert.rejects(
        api.settleBalance(req, {
          ...post,
          mode: actual === 'income' ? 'note' : 'income',
        }),
      );
      await api.settleBalance(req, post);
      await assert.rejects(api.settleBalance(req, post));
      const list = await api.list({ day });
      assert.equal(list.remainingDifference, 0);
      assert.equal(list.difference, 0);
      assert(list.rows.every((r) => r.status === 'grouped'));
      const summary = (
        await finance.dashboardReconciliation({ startDate: day, endDate: day })
      ).data.summary;
      assert.equal(summary.allPaidAmountTotal, 1000);
      assert.equal(summary.orderPaidAmountTotal, 0);
      assert.equal(summary.otherIncomeTotal, actual === 'income' ? 1000 : 0);
      assert.equal(summary.heldBalanceTotal, actual === 'note' ? 1000 : 0);
      assert.equal(summary.rechargeAmountTotal, actual === 'credit' ? 1000 : 0);
      const wallet = await db.walletAccount.findUnique({
        where: { userId: user.id },
      });
      assert.equal(
        Number(wallet?.availableBalance || 0),
        actual === 'income' ? 0 : i === 3 && actual === 'credit' ? 2000 : 1000,
      );
      const report = await buildReport(db, '2024-11');
      assert.equal(
        report.checks.find((c) => c.day === day).expected.gross,
        100000,
      );
      console.log('PASS claim', claim, actual);
    }
  }
}
async function hours() {
  const day = '2024-12-19',
    at = new Date(day + 'T18:28:35+08:00');
  const u = await db.user.findFirst({ where: { phone: 'dup-staff' } });
  const project = await db.gameProject.findFirst();
  for (const n of [48, 96]) {
    const o = await db.order.create({
      data: {
        autoSerial: 'TEST-HR-' + n,
        openedAt: at,
        paidAmount: 144,
        projectSnapshot: { billingMode: 'HOURLY' },
        status: 'REFUNDED',
        receivableAmount: 96,
        isPaid: true,
        paymentTime: at,
        projectId: project.id,
        dispatcherId: u.id,
        orderSource: 'CUSTOMER_SERVICE_MANUAL',
      },
    });
    const orderId = o.id;
    const p = await db.orderPayment.create({
      data: {
        orderId,
        paymentNo: 'PAY-HR-' + n,
        channel: 'MANUAL_CONFIRMED',
        amount: 96,
        status: 'SUCCESS',
      },
    });
    await db.order.update({
      where: { id: orderId },
      data: { latestPaymentId: p.id },
    });
    for (const [kind, amount] of [
      ['INITIAL', 96],
      ['SUPPLEMENT', 48],
    ])
      await db.orderReceipt.create({
        data: {
          kind,
          orderId,
          amount,
          receiptKey: kind + ':' + orderId,
          autoSerial: o.autoSerial,
          channel: 'MANUAL_CONFIRMED',
          orderSource: o.orderSource,
          paidAt: at,
        },
      });
    for (const [refundType, amount] of [
      ['PARTIAL', 48],
      ['FULL', n],
    ])
      await db.orderRefund.create({
        data: {
          orderId,
          amount,
          refundType,
          refundNo: 'HR-' + orderId + refundType,
          status: 'MANUAL_REQUIRED',
          channel: 'MANUAL_CONFIRMED',
        },
      });
  }
  const report = await api.audit({});
  assert.equal(report.checked, 2);
  assert.deepEqual(
    report.items.map((i) => [i.serial, i.paid, i.pending, i.gap]),
    [['TEST-HR-48', 14400, 9600, 4800]],
  );
  assert.deepEqual(await api.audit({}), report);
  console.log(
    'PASS: historical 96 + 48 audit, partial 48 + full 48 flagged, full 96 cleared',
  );
}
run()
  .then(hours)
  .then(claims)
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());

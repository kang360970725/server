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
async function run(day, hold, linked, single = false) {
  const at = (t) => new Date(day + 'T' + t + '+08:00');
  const user = await db.user.create({
    data: { phone: 'sqb-' + day, password: 'test', name: 'Customer' },
  });
  const memberCode = '2026' + user.id;
  const gameId = '1200000' + user.id;
  await db.memberProfile.create({ data: { userId: user.id, memberCode } });
  if (linked)
    await db.memberGameCard.create({
      data: {
        userId: user.id,
        gameCategoryId: 'A',
        gameCategoryName: 'Test',
        gameUniqueId: gameId,
      },
    });
  const csr = await db.user.create({
    data: {
      phone: 'csr-' + day,
      password: 'test',
      userType: 'CUSTOMER_SERVICE',
    },
  });
  const staff = {
    user: { userId: csr.id, permissions: ['finance:expense:manage'] },
  };
  const admin = {
    user: {
      userId: csr.id,
      permissions: ['finance:expense:manage', 'users:member:recharge:button'],
    },
  };
  const project = await db.gameProject.create({
    data: {
      name: 'Test',
      price: 320,
      type: 'EXPERIENCE',
      billingMode: 'HOURLY',
    },
  });
  for (const [amount, time, assigned] of single
    ? [[824, '22:00:06', '13:59:53']]
    : [
        [320, '22:00:06', '13:59:53'],
        [504, '22:00:20', '17:32:02'],
      ]) {
    const o = await db.order.create({
      data: {
        autoSerial: day + amount,
        customerGameId: gameId,
        createdAt: at(assigned),
        openedAt: at(assigned),
        projectId: project.id,
        projectSnapshot: { name: 'Test' },
        isPaid: true,
        paidAmount: amount,
        receivableAmount: amount,
        status: 'COMPLETED',
        paymentTime: at(time),
        dispatcherId: csr.id,
        orderSource: 'CUSTOMER_SERVICE_MANUAL',
      },
    });
    await db.orderDispatch.create({
      data: {
        orderId: o.id,
        status: 'COMPLETED',
        assignedAt: at(assigned),
        round: 1,
      },
    });
  }
  const reference = 'TEST-' + day;
  const bill = await db.sqbStatementLine.create({
    data: {
      day,
      key: createHash('sha256').update(day).digest('hex'),
      cents: 84000,
      time: day + ' 21:42:19',
      refs: [reference],
      operatorId: csr.id,
    },
  });
  const initial = await api.list({ day });
  assert.equal(initial.difference, 1600);
  const card = (await api.analysis({ day })).cards.find(
    (c) => c.difference === 1600 && c.bills[0]?.key === bill.key,
  );
  assert(card);
  const base = {
    day,
    caseId: identity(day, { bill }),
    version: 0,
    cardId: card.id,
  };
  const summary = async (held) => {
    const list = await api.list({ day });
    assert.equal(list.difference, 0);
    assert.equal(list.remainingDifference, 0);
    assert(list.rows.every((r) => r.status === 'grouped'));
    const report = await buildReport(db, day.slice(0, 7));
    const expected = report.checks.find((c) => c.day === day).expected;
    assert.equal(expected.gross, 84000);
    const rec = (
      await finance.dashboardReconciliation({ startDate: day, endDate: day })
    ).data.summary;
    assert.equal(rec.orderPaidAmountTotal, 824);
    assert.equal(rec.allPaidAmountTotal, 840);
    assert.equal(rec.heldBalanceTotal, held ? 16 : 0);
    assert.equal(rec.rechargeAmountTotal, held ? 0 : 16);
    const wallet = await db.walletAccount.findUnique({
      where: { userId: user.id },
    });
    assert.equal(Number(wallet?.availableBalance || 0), held ? 0 : 16);
    const back = await api.backlog({ day }, admin);
    assert(!back.items.some((i) => i.day === day));
    const archive = back.archive.find((i) => i.day === day);
    assert.equal(archive.row.balance.cents, 1600);
    assert.equal(
      archive.steps.at(-1).action,
      held ? 'balance_note' : 'balance_credit',
    );
    console.log(
      day,
      'held',
      held,
      'gross',
      expected.gross,
      'wallet',
      Number(wallet?.availableBalance || 0),
      'open',
      list.remainingDifference,
    );
  };
  const preview = await api.balancePreview(staff, base);
  assert.equal(preview.cents, 1600);
  assert(!preview.member);
  const post = {
    ...base,
    token: preview.token,
    reference,
    confirmed: true,
    note: '客户核实留存',
    mode: 'note',
  };
  await assert.rejects(
    api.settleBalance(staff, { ...post, mode: 'credit' }),
    /权限/,
  );
  await assert.rejects(
    api.settleBalance(staff, { ...post, reference: 'wrong' }),
  );
  if (hold) {
    await api.settleBalance(staff, post);
    await summary(true);
    await assert.rejects(api.settleBalance(staff, post));
    base.version = 1;
    delete base.cardId;
  }
  const dest = await api.balancePreview(admin, {
    ...base,
    memberCode: linked ? undefined : memberCode,
  });
  assert.equal(dest.member.memberCode, memberCode);
  assert.equal(dest.held, hold);
  assert.equal(dest.cents, 1600);
  const input = {
    ...base,
    mode: 'credit',
    token: dest.token,
    memberCode: linked ? '' : memberCode,
    confirmed: true,
    reference,
    note: '客户已核实会员',
    cents: 84000,
  };
  const execute = () => api.settleBalance(admin, input);
  const original = member.creditSqbBalanceTx;
  member.creditSqbBalanceTx = async (...args) => {
    await original.apply(member, args);
    throw Error('ROLLBACK');
  };
  try {
    await assert.rejects(execute(), /ROLLBACK/);
  } finally {
    member.creditSqbBalanceTx = original;
  }
  assert.equal(
    await db.memberRechargeOrder.count({ where: { userId: user.id } }),
    0,
  );
  assert.equal(
    await db.walletTransaction.count({ where: { userId: user.id } }),
    0,
  );
  const result = await Promise.allSettled([execute(), execute()]);
  if (result.filter((r) => r.status === 'fulfilled').length !== 1)
    throw Error(JSON.stringify(result));
  await assert.rejects(execute());
  await summary(false);
  assert.equal(
    await db.memberRechargeOrder.count({ where: { userId: user.id } }),
    1,
  );
  const lot = await db.memberBalanceLot.findFirst({
    where: { userId: user.id },
  });
  assert.equal(+lot.principalRemaining, 16);
  const logs = await db.walletTransaction.findMany({
    where: { userId: user.id },
  });
  assert.equal(logs.length, 1);
  assert(logs[0].remark.includes(reference));
  assert.equal(
    (
      await db.order.aggregate({
        where: { customerGameId: gameId },
        _sum: { paidAmount: true },
      })
    )._sum.paidAmount,
    824,
  );
}
(async () => {
  const base = Math.min(
    Date.now() - 86400000,
    Date.parse('2026-12-18T04:00:00Z'),
  );
  const day = (offset) =>
    new Date(base - 86400000 * offset).toISOString().slice(0, 10);
  await run(day(0), true, false);
  await run(day(3), false, true);
  await run(day(6), false, false, true);
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());

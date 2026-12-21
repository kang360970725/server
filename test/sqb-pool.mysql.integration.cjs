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
const { checkPoolSource } = require('../src/finance/sqb-pool');
async function run() {
  const user = await db.user.create({
    data: { phone: 'pool-csr', password: 'test', userType: 'CUSTOMER_SERVICE' },
  });
  const actor = {
    user: { userId: user.id, permissions: ['finance:expense:manage'] },
  };
  const project = await db.gameProject.create({
    data: {
      name: 'Pool',
      price: 128,
      type: 'EXPERIENCE',
      billingMode: 'HOURLY',
    },
  });
  const d1 = '2025-12-14',
    d2 = '2025-12-19';
  const order = (
    day,
    amount,
    autoSerial,
    status = 'COMPLETED',
    customerGameId = '12345678',
  ) => {
    const at = new Date(day + 'T10:00:00+08:00');
    return db.order.create({
      data: {
        autoSerial,
        customerGameId,
        createdAt: at,
        openedAt: at,
        projectId: project.id,
        projectSnapshot: { name: 'Pool' },
        isPaid: true,
        paidAmount: amount,
        receivableAmount: amount,
        status,
        paymentTime: at,
        dispatcherId: user.id,
        orderSource: 'CUSTOMER_SERVICE_MANUAL',
      },
    });
  };
  const bill = (day, amount, ref, ...extra) =>
    db.sqbStatementLine.create({
      data: {
        day,
        key: createHash('sha256')
          .update(ref + ':' + amount)
          .digest('hex'),
        cents: amount * 100,
        time: day + ' 10:01:00',
        refs: [ref, ...extra],
        operatorId: user.id,
      },
    });
  const book = (day, sourceDay = day) => api.pool({ day, sourceDay });
  const link = (day, b, o, cents, from) => ({
    day,
    sourceDay: b.day,
    sourceId: from?.id,
    lineKey: b.key,
    receiptId: 'ORDER:' + o.id,
    cents,
  });
  const sign = async (body, b) => ({
    ...body,
    token: (await api.previewPool(body)).token,
    confirmed: true,
    reference: b.refs[0],
    note: '核对完整凭证',
    noPayout: true,
  });
  const undo = (day, id) =>
    api.reversePool(actor, { day, id, confirmed: true, note: '核对后撤销' });
  const a = await order(d1, 108, 'A'),
    b = await order(d1, 276, 'B'),
    c = await order(d1, 88, 'C', 'COMPLETED', '22222222');
  const src = await bill(d1, 384, 'merged');
  const old = await order(d1, 48, 'OLD', 'REFUNDED');
  await db.orderRefund.create({
    data: {
      orderId: old.id,
      refundNo: 'pool-refund',
      channel: 'MANUAL_OFFLINE',
      status: 'MANUAL_REQUIRED',
      amount: 48,
      createdAt: new Date(d2 + 'T09:00:00+08:00'),
      raw: { originalPaymentChannel: 'MANUAL_CONFIRMED' },
    },
  });
  const pay = await bill(d1, 48, 'retained'),
    archive = await order(d1, 50, 'ARCHIVE', 'ARCHIVED'),
    prepaid = await bill(d1, 50, 'archive');
  const target = await order(d2, 128, 'NEW'),
    extra = await bill(d2, 80, 'additional'),
    next = await order(d2, 50, 'NEXT');
  const original = await db.order.findMany({ orderBy: { id: 'asc' } });
  const first = await sign(link(d1, src, a, 10800), src);
  assert.equal(await db.sqbReview.count(), 0);
  assert.equal(await db.sqbFollowUp.count(), 0);
  await assert.rejects(
    api.confirmPool({ user: { userId: 1, permissions: [] } }, first),
  );
  await assert.rejects(
    api.confirmPool(actor, { ...first, reference: 'wrong' }),
  );
  await assert.rejects(api.previewPool({ ...first, cents: 10801 }));
  const race = await Promise.allSettled([
    api.confirmPool(actor, first),
    api.confirmPool(actor, first),
  ]);
  assert.equal(
    race.filter((x) => x.status === 'fulfilled').length,
    1,
    JSON.stringify(race),
  );
  assert.equal(
    (await book(d1)).funds.find((f) => f.lineKey === src.key).remaining,
    27600,
  );
  await assert.rejects(api.previewPool(link(d1, src, c, 8800)));
  const second = await api.confirmPool(
    actor,
    await sign(link(d1, src, b, 27600), src),
  );
  assert.equal((await book(d1)).summary.less, 8800);
  await undo(d1, second.id);
  await assert.rejects(undo(d1, second.id));
  assert.equal(
    (await book(d1)).funds.find((f) => f.lineKey === src.key).used,
    10800,
  );
  await undo(d1, race.find((x) => x.value).value.id);
  await assert.rejects(api.confirmPool(actor, first));
  assert.equal(await db.sqbReview.count(), 0);
  const prior = await book(d2, d1);
  assert.equal(prior.originals.length, 2, JSON.stringify(prior.originals));
  const transfer = await sign(link(d2, pay, target, 4800, old), pay);
  await assert.rejects(
    api.confirmPool(actor, { ...transfer, noPayout: false }),
  );
  const calc = await api.previewPool(transfer);
  assert.deepEqual(
    [calc.before, calc.after, calc.sourceBefore, calc.sourceAfter],
    [-9800, -5000, -8800, -8800],
  );
  const applied = await api.confirmPool(actor, transfer);
  const current = await api.list({ day: d2 });
  assert.equal(current.remainingDifference, -5000);
  const partial = await api.analysis({ day: d2 });
  assert.equal(partial.negative + partial.positive, -5000);
  const marker = current.rows.find((r) => r.poolUsed === 4800);
  await assert.rejects(
    api.review(actor, { day: d2, undo: marker.decision.id }),
  );
  await assert.rejects(
    api.reversePool(
      { user: { userId: user.id, permissions: [] } },
      { day: d2, id: applied.id, note: '拒绝', confirmed: true },
    ),
  );
  await assert.rejects(checkPoolSource(db, old.id));
  await assert.rejects(api.confirmPool(actor, transfer));
  assert.equal(
    (await book(d2)).items.find((i) => i.orderId === target.id).remaining,
    8000,
  );
  await api.confirmPool(
    actor,
    await sign(link(d2, extra, target, 8000), extra),
  );
  const retained = await api.confirmPool(
    actor,
    await sign(link(d2, prepaid, next, 5000, archive), prepaid),
  );
  await assert.rejects(checkPoolSource(db, archive.id));
  const result = await api.list({ day: d2 });
  assert.equal(result.pool.inherited, 9800);
  assert.equal(result.difference, -9800);
  assert.equal(result.pool.remaining, 0);
  assert.equal(result.pool.clear, true);
  assert.equal((await book(d1)).summary.raw, -8800);
  await undo(d2, retained.id);
  await undo(d1, applied.id);
  await checkPoolSource(db, old.id);
  assert.deepEqual(
    await db.order.findMany({ orderBy: { id: 'asc' } }),
    original,
  );
  assert.equal((await book(d2)).summary.remaining, -9800);
  const late = await bill(d2, 88, 'late');
  const recovery = await api.confirmPool(
    actor,
    await sign(link(d1, late, c, 8800), late),
  );
  assert.equal((await book(d1)).summary.remaining, 0);
  assert.equal((await book(d2)).summary.remaining, -9800);
  await bill(d2, -88, 'late');
  assert.ok((await book(d1)).summary.stale > 0);
  await undo(d1, recovery.id);
  const history = await order(d1, 144, 'HISTORY', 'REFUNDED');
  await bill(d1, 144, 'history');
  for (const n of [1, 2])
    await db.orderRefund.create({
      data: {
        orderId: history.id,
        refundNo: 'history' + n,
        channel: 'MANUAL_CONFIRMED',
        status: 'MANUAL_REQUIRED',
        amount: 48,
        refundType: 'PARTIAL',
        createdAt: new Date(d2 + 'T10:00:00+08:00'),
      },
    });
  const held = await order(d1, 64, 'STORED', 'ARCHIVED');
  await db.order.update({
    where: { id: held.id },
    data: { balanceCapturedAmount: 64 },
  });
  await bill(d1, 64, 'other');
  const filtered = await book(d2, d1);
  assert(
    !filtered.originals.some((r) => [held.id, history.id].includes(r.sourceId)),
  );
  assert(!filtered.funds.find((f) => f.ref === 'history').remaining);
  {
    const day = '2025-12-21',
      nextDay = '2025-12-22';
    const ref = '100000000000001',
      channel = '9999999901';
    const partial = await bill(day, 100, ref, channel);
    const separate = await bill(day, 200, 'separate');
    const dest = await order(day, 218, 'SPLIT');
    const oldPlan = await sign(link(day, partial, dest, 1800), partial);
    await bill(nextDay, -82, ref + '-123456', channel);
    const left = await book(day);
    assert.equal(left.summary.raw, 8200);
    assert.equal(left.summary.remaining, 0);
    assert.equal(left.summary.stale, 0);
    assert.equal(left.funds.find((f) => f.ref === ref).remaining, 1800);
    assert.equal((await book(nextDay)).summary.remaining, 0);
    assert.equal((await book(nextDay)).summary.raw, -8200);
    assert.equal((await api.list({ day })).remainingDifference, 0);
    const details = await api.analysis({ day });
    assert.equal(details.positive, 21800);
    const seed = details.checklist.find((t) => t.split)?.split;
    assert.equal(seed.receiptId, 'ORDER:' + dest.id);
    assert.deepEqual(
      seed.flows.map((f) => f.cents).sort((x, y) => x - y),
      [1800, 20000],
    );
    assert.ok(details.cards.some((c) => c.kind === 'split' && c.split));
    assert.equal(
      (
        await api.groupPreview({
          day,
          sourceDay: day,
          parts: seed.flows.map((f) => ({
            receiptId: seed.receiptId,
            lineKey: f.lineKey,
            cents: f.cents,
          })),
        })
      ).total,
      21800,
    );
    assert.ok(
      details.checklist.some(
        (t) =>
          t.title.includes('部分退款后分笔') &&
          t.difference === 0 &&
          t.events.some((e) => e.time.startsWith(nextDay)),
      ),
    );
    assert.ok(
      details.cards
        .filter((c) => c.bills.some((b) => b.key === partial.key))
        .every((c) => !c.confirmable),
    );
    await assert.rejects(
      api.review(actor, {
        day,
        lineKey: partial.key,
        receiptId: 'ORDER:' + dest.id,
        reference: ref,
        reason: '旧入口',
      }),
    );
    const parts = [
      link(day, partial, dest, 1800),
      link(day, separate, dest, 20000),
    ];
    const plan = { day, sourceDay: day, parts };
    const before = await db.sqbReview.count();
    const beforeJournal = await db.sqbFollowUp.count();
    const preview = await api.groupPreview(plan);
    assert.equal(preview.total, 21800);
    assert.equal(preview.items[0].remaining, 0);
    assert.equal(preview.token, undefined);
    assert.equal(await db.sqbReview.count(), before);
    assert.equal(await db.sqbFollowUp.count(), beforeJournal);
    await assert.rejects(
      api.groupPreview({ ...plan, parts: [parts[0], parts[0]] }),
    );
    await assert.rejects(api.previewPool({ ...parts[0], cents: 1801 }));
    await assert.rejects(api.confirmPool(actor, oldPlan));
    const first = await api.confirmPool(actor, await sign(parts[0], partial));
    const second = await api.confirmPool(actor, await sign(parts[1], separate));
    assert.equal((await book(day)).summary.clear, true);
    await bill(nextDay, -1, ref + '-123457', channel);
    assert.ok((await book(day)).summary.stale > 0);
    assert.equal(
      (await book(day)).funds.find((f) => f.ref === ref).remaining,
      0,
    );
    await undo(day, first.id);
    await undo(day, second.id);
    assert.equal(
      (await book(day)).funds.find((f) => f.ref === ref).remaining,
      1700,
    );
    for (const [amount, returned] of [
      [940, 250],
      [509, 364],
    ]) {
      const root = '20000000000' + amount,
        alias = '800000000' + amount;
      await bill(nextDay, amount, root, alias);
      await bill(nextDay, -returned, root + '-123456', alias);
      const updated = await book(nextDay);
      assert.equal(
        updated.funds.find((f) => f.ref === root).remaining,
        (amount - returned) * 100,
      );
      assert.equal(updated.summary.refundEffect, -8300);
    }
  }
  {
    const day = '2025-12-24';
    const src = await bill(day, 100, 'group');
    const a = await order(day, 80, 'SAME-1'),
      b = await order(day, 70, 'SAME-2'),
      different = await order(day, 70, 'DIFFERENT', 'COMPLETED', '12121212');
    const trial = (v, who) =>
      api.groupPreview({
        day,
        sourceDay: day,
        parts: [link(day, src, a, 6000), link(day, src, who, v)],
      });
    await assert.rejects(trial(4100, b));
    await assert.rejects(trial(4000, different));
    const shared = await trial(4000, b);
    assert.equal(shared.funds[0].remaining, 0);
    assert.equal(shared.items.length, 2);
    assert.equal(shared.before, shared.after);
    const extra = await bill(day, 100, 'same-face');
    const clean = (await book(day)).funds.find((f) => f.lineKey === extra.key);
    assert.deepEqual(
      clean.notices.map((n) => n.level),
      ['candidate'],
    );
    assert.equal((await trial(4000, b)).notices[0].level, 'candidate');
    assert.ok(
      (await book(day)).funds
        .find((f) => f.lineKey === extra.key)
        .warnings.some((w) => w.includes('同额可用流水')),
    );
    await assert.rejects(
      api.groupPreview({
        day,
        sourceDay: day,
        parts: [link(day, src, a, 6000), link(day, extra, a, 2100)],
      }),
    );
  }
  {
    const day = '2025-12-25';
    const t = await order(day, 178, 'NORMAL');
    await bill(day, 20, 'small');
    await bill(day, 158, 'large');
    const info = await api.analysis({ day });
    const hint = info.checklist.find((t) => t.split)?.split;
    assert.equal(hint.receiptId, 'ORDER:' + t.id);
    assert.equal(hint.cents, 17800);
    const conflict = await bill(day, 88, 'shared-88');
    await order(day, 88, 'CO-1');
    await order(day, 88, 'CO-2');
    const flagged = (await book(day)).funds.find(
      (f) => f.lineKey === conflict.key,
    );
    assert.ok(flagged.notices.some((n) => n.level === 'review'));
    await bill(day, -1, 'small');
    const held = (await book(day)).funds.find((f) => f.ref === 'small');
    assert.ok(held.notices.some((n) => n.level === 'stop'));
    assert.equal(held.remaining, 0);
    assert.ok(!(await api.analysis({ day })).checklist.some((t) => t.split));
  }
  console.log('pool integration passed');
}
run().finally(() => db.$disconnect());

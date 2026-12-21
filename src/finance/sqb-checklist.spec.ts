import { matchBills } from './sqb-match';
import { reconcileSaved } from './sqb-reconcile';
import { analyse } from './sqb-analysis';
import { buildChecklist } from './sqb-checklist';
import type { Row } from './sqb-follow';
import { storedReport } from './stored-value';
import { isStored } from './payment-source';
import { StoredValueController } from './stored-value.controller';
import { SqbController } from './sqb.controller';

// Replay the disputed rows only, anonymised. Matched totals are checked separately.
function replay(day: string) {
  const rows: Row[] = [],
    meta: any[] = [];
  const at = (s: string) => new Date(day + 'T' + s + '+08:00');
  function order(
    id: number,
    price: number,
    t: string,
    customer = id,
    assigned = t,
  ) {
    const m = {
      id,
      openedAt: at(assigned),
      customerGameId: customer ? String(900000 + customer) : null,
      projectId: 1,
      projectSnapshot: { name: '项目' },
      dispatches: [
        { assignedAt: at(assigned), participants: [{ userId: 10 }] },
      ],
      refunds: [] as any[],
    };
    meta.push(m);
    const row: Row = {
      status: 'systemOnly',
      receipt: {
        time: day + ' ' + t,
        kind: 'INITIAL',
        orderId: id,
        id: 'ORDER:' + id,
        serial: 'S' + id,
        cents: price * 100,
        staff: '客服',
        refs: [],
      },
    };
    rows.push(row);
    return { m, row };
  }
  function flow(price: number, t: string, target?: Row) {
    const bill = {
      day,
      key: t,
      refs: [t],
      cents: price * 100,
      time: day + ' ' + t,
      fee: 0,
    };
    if (target) Object.assign(target, { bill, status: 'offset' });
    else rows.push({ bill, status: 'billOnly' });
  }
  function check(net: number) {
    const before = JSON.stringify(rows);
    const a = analyse(day, rows, meta);
    const tasks = buildChecklist(day, rows, meta, a, []);
    const ids = tasks.flatMap((t) => t.cases.map((c) => c.caseId));
    expect(new Set(ids).size).toBe(ids.length);
    expect(tasks.reduce((s, t) => s + t.difference, 0)).toBe(net * 100);
    expect(a.negative + a.positive).toBe(net * 100);
    expect(JSON.stringify(rows)).toBe(before);
    return tasks;
  }
  async function trial() {
    const raw = matchBills(
      day,
      rows.flatMap((r) => (r.bill ? [r.bill] : [])),
      rows.flatMap((r) => (r.receipt ? [r.receipt] : [])),
      [],
    );
    const paired = await reconcileSaved(
      {
        orderDispatch: {
          findMany: async () =>
            meta.map((m) => ({
              orderId: m.id,
              assignedAt: m.dispatches[0].assignedAt,
            })),
        },
      } as any,
      raw,
    );
    rows.splice(0, rows.length, ...paired);
  }
  return { order, flow, at, rows, check, trial };
}
it('12/14 separates missing prior statement, price gap, and exact joint payment', () => {
  const { order, flow, check } = replay('2026-12-14');
  order(1, 388, '00:04:00');
  order(2, 88, '00:46:33', 2, '01:02:10');
  order(3, 258, '19:29:51');
  const resumed = order(4, 388, '22:12:12', 4, '22:16:18');
  Object.assign(resumed.m.dispatches[0], {
    archivedAt: new Date('2026-12-14T23:39:43+08:00'),
  });
  resumed.m.dispatches.push({
    assignedAt: new Date('2026-12-15T19:09:33+08:00'),
    participants: [],
  });
  order(5, 108, '20:51:29');
  order(6, 276, '22:26:39', 5);
  flow(96, '01:00:39');
  flow(384, '20:14:00');
  const tasks = check(-1026);
  expect(tasks.map((t) => t.difference)).toEqual([
    -38800, -38800, -25800, 800, 0,
  ]);
  expect(tasks[0].reason.join('')).toContain('2026-12-13');
  expect(tasks[4].title).toContain('合并');
  expect(tasks[1].title).toContain('存单续派');
  expect(tasks[1].reason.join()).toContain('2026-12-15 19:09:33 续派');
});
it.each([
  ['00:04:00', '01:12:33', 388],
  ['19:29:51', '21:45:07', 258],
] as const)(
  '12/14 direct completion at %s is not storage or resumption',
  (start, end, yuan) => {
    const { order, at, check } = replay('2026-12-14');
    const { m } = order(1, yuan, start);
    Object.assign(m.dispatches[0], {
      archivedAt: at(end),
      completedAt: at(end),
    });
    const [task] = check(-yuan);
    expect(task.events.some((e) => e.label.endsWith(' 完成'))).toBe(true);
    expect(task.events.some((e) => e.label.endsWith(' 存单'))).toBe(false);
    expect(task.reason.join('')).not.toMatch(/存单|续派/);
    m.dispatches.push({ assignedAt: at('23:00:00'), participants: [] });
    const [again] = check(-yuan);
    expect(again.title + again.reason.join('')).not.toMatch(/存单|续派/);
  },
);
it('storage before completion is preserved without claiming a later dispatch', () => {
  const { order, at, check } = replay('2026-12-14');
  const { m } = order(1, 388, '19:00:00');
  Object.assign(m.dispatches[0], {
    archivedAt: at('20:00:00'),
    completedAt: at('22:00:00'),
  });
  const [task] = check(-388);
  expect(task.events.some((e) => e.label.endsWith(' 存单'))).toBe(true);
  expect(task.reason.join('')).toContain('20:00:00 存单');
  expect(task.reason.join('')).not.toContain('续派');
});
it('12/19 traces the old hourly supplement, refund split, upgrade and unclaimed payment once', async () => {
  const { order, flow, at, rows, check, trial } = replay('2026-12-19');
  const pending = (n: number, t: string, type = 'FULL') => ({
    status: 'MANUAL_REQUIRED',
    amount: n,
    createdAt: at(t),
    refundType: type,
  });
  const old = order(1, 96, '18:28:35', 0);
  Object.assign(old.m.dispatches[0], {
    archivedAt: at('21:04:16'),
    completedAt: at('21:04:16'),
  });
  old.m.refunds = [pending(48, '21:03:54', 'PARTIAL'), pending(48, '21:04:16')];
  flow(96, '18:27:58', old.row);
  const supplement = {
    receipt: {
      ...old.row.receipt,
      id: 'SUPPLEMENT:1',
      time: '2026-12-19 20:47:27',
      kind: 'SUPPLEMENT',
      cents: 4800,
    },
    status: 'offset',
  };
  rows.push(supplement);
  flow(48, '20:46:58', supplement);
  order(2, 96, '21:04:37');
  order(3, 48, '21:05:31', 2);
  const swap = order(4, 48, '20:55:10');
  swap.m.refunds = [pending(48, '20:56:50')];
  flow(48, '21:17:54', swap.row);
  order(5, 128, '21:17:20', 4, '20:58:18');
  flow(80, '21:17:00');
  order(6, 218, '02:54:29');
  flow(200, '02:43:38');
  flow(100, '02:49:35');
  flow(1000, '18:48:40');
  order(7, 218, '09:39:39');
  order(8, 178, '09:39:54', 7);
  flow(396, '09:36:36');
  order(9, 108, '13:22:00');
  order(10, 199, '16:07:00', 9);
  flow(307, '19:21:51');
  order(11, 108, '23:43:28');
  flow(108, '20:43:12');
  const tasks = check(890);
  expect(tasks.map((t) => t.difference)).toEqual([
    100000, -14400, -4800, 8200, 0, 0, 0,
  ]);
  expect(tasks[0].title).toContain('待认领');
  expect(tasks[1].events.map((x) => x.label).join()).not.toContain(' 存单');
  expect(tasks[1].reason.join('')).toContain('小时单补收');
  expect(tasks[1].events.map((x) => x.label).join()).toContain('部分退单');
  expect(tasks[2].title).toContain('补差价');
  await trial();
  const fromDispatch = check(890);
  expect(fromDispatch.map((t) => t.difference)).toEqual([
    100000, -14400, -4800, 8200, 0, 0, 0,
  ]);
  expect(fromDispatch[1].reason.join()).toContain('同额');
  const cash = rows.find((r) => r.bill?.time.endsWith('02:49:35'));
  cash.bill.cents = 1800;
  cash.refundTrace = {
    payment: {
      key: 'p',
      day: cash.bill.day,
      ref: 'p',
      time: cash.bill.time,
      cents: 10000,
    },
    returned: 8200,
    net: 1800,
    evidence: '原流水和通道一致',
    refunds: [
      {
        day: '2026-12-20',
        time: '2026-12-20 10:56:14',
        key: 'r',
        ref: 'r',
        cents: -8200,
      },
    ],
  };
  const net = check(808);
  expect(net.filter((t) => t.difference).map((t) => t.difference)).toEqual([
    100000, -14400, -4800,
  ]);
  expect(net.filter((t) => !t.difference)).toHaveLength(4);
});
it('keeps a member paying externally separate from captured or reserved money', () => {
  expect(
    isStored({
      customerUserId: 12,
      payments: [{ channel: 'MANUAL', status: 'SUCCESS' }],
    } as any),
  ).toBe(false);
  expect(
    isStored({ payments: [{ channel: 'BALANCE', status: 'FAILED' }] } as any),
  ).toBe(false);
  expect(isStored({ balanceReservationStatus: 'HELD' })).toBe(true);
  expect(
    isStored({ payments: [{ channel: 'BALANCE', status: 'SUCCESS' }] } as any),
  ).toBe(true);
});
it('12/14 flags three distinct stored orders, not three dispatches of one order or a cash payment', () => {
  const day = '2026-12-14';
  const { at } = replay(day);
  const orders = ['19:45:46', '19:48:02', '19:49:21'].map((s, i) => ({
    id: i + 1,
    openedAt: at(s),
    customerUserId: 99,
    projectId: 1,
    paidAmount: 128,
    payments: [{ id: i + 1, channel: 'BALANCE', amount: 128 }],
    refunds: [],
    dispatches: [
      {
        assignedAt: at(s),
        acceptedAllAt: at(s),
        archivedAt: new Date(+at(s) + [10, 7, 3150][i] * 1000),
        participants: [{ userId: 1 }, { userId: 2 }],
      },
    ],
  }));
  const entries = orders.flatMap((o) => [
    {
      orderId: o.id,
      sourceType: 'ORDER_PAYMENT_BALANCE',
      sourceId: o.id,
      amount: 128,
      direction: 'OUT',
      userId: 99,
    },
    {
      orderId: o.id,
      bizType: 'SETTLEMENT_EARNING_BASE',
      amount: 103.6,
      direction: 'IN',
      userId: 1,
    },
  ]);
  const result = storedReport(day, orders as any, entries as any);
  expect(result.groups[0]).toMatchObject({ risk: 25600, serviceRisk: 20720 });
  expect(result.items.every((r) => !r.issues.length)).toBe(true);
  expect(storedReport(day, orders as any, []).items[0].issues.join()).toContain(
    '钱包支出',
  );
  expect(
    storedReport(
      day,
      orders.map((o, i) => ({ ...o, customerUserId: i + 1 })) as any,
      entries as any,
    ).groups,
  ).toHaveLength(0);
});
it('requires separate wallet access before reading stored orders', async () => {
  const db = { $transaction: jest.fn() };
  await expect(
    new StoredValueController(db as any).list(
      { user: { userId: 2, permissions: ['finance:dashboard:view'] } },
      { day: '2024-01-01' },
    ),
  ).rejects.toThrow('钱包');
  expect(db.$transaction).not.toHaveBeenCalled();
});
it('a claim records evidence but never marks income verified', async () => {
  const db: any = {
    sqbFollowUp: { findFirst: async () => null, create: jest.fn() },
    sqbReview: { createMany: jest.fn() },
    $transaction: (fn) => fn(db),
  };
  const day = '2024-01-01',
    c = new SqbController(db, {} as any);
  const { rows, flow } = replay(day);
  flow(1000, '18:48:40');
  jest.spyOn(c as any, 'checked').mockResolvedValue(rows);
  const input = {
    day,
    caseId: day + ':B:18:48:40',
    version: 0,
    note: '核实预存凭证',
    action: 'investigate',
    claim: '预存款',
  };
  await c.follow({ user: { userId: 1 } }, input);
  expect(db.sqbReview.createMany).not.toHaveBeenCalled();
  expect(db.sqbFollowUp.create.mock.calls[0][0].data.reference).toContain(
    '预存款',
  );
  await expect(
    c.follow({ user: { userId: 1 } }, { ...input, claim: '未知' }),
  ).rejects.toThrow();
});

it('excludes legacy stored snapshots, supplements and refunds while retaining external orders and actual recharge', async () => {
  const { FinanceService } = await import('./finance.service');
  const day = '2024-12-14',
    at = new Date(day + 'T10:00:00+08:00');
  const stored = {
    id: 11,
    autoSerial: 'stored',
    balanceReservationStatus: 'SETTLED',
    paymentTime: at,
    paidAmount: 128,
  };
  const cash = {
    id: 12,
    customerUserId: 99,
    autoSerial: 'external',
    paymentTime: at,
    paidAmount: 108,
    latestPayment: { channel: 'SHOUQIANBA_WAP' },
  };
  const db: any = {
    order: {
      findMany: async ({ where }) => (where.id ? [stored] : [stored, cash]),
    },
    orderReceipt: {
      findMany: async ({ where }) =>
        where.orderId
          ? []
          : ['INITIAL', 'SUPPLEMENT'].map((kind) => ({
              orderId: 11,
              receiptKey: kind + ':11',
              amount: 32,
              paidAt: at,
              channel: 'MANUAL',
              kind,
            })),
    },
    memberRechargeOrder: {
      findMany: async () => [
        {
          id: 1,
          rechargeNo: 'RC1',
          channel: 'MANUAL',
          paidAt: at,
          payAmount: 1000,
        },
      ],
    },
    orderRefund: {
      findMany: async () => [
        {
          id: 1,
          order: stored,
          orderId: 11,
          channel: 'MANUAL',
          amount: 10,
          refundedAt: at,
        },
      ],
    },
    sqbFollowUp: { findMany: async () => [] },
    $transaction: (fn) => fn(db),
  };
  const controller = new SqbController(db, new FinanceService(db));
  const lines = await (controller as any).receipts(day);
  expect(lines.map((r) => r.serial)).toEqual(['external', 'RC1']);
});
it('separates held, released and returned funds from spending, and omits reversed service earnings', () => {
  const day = '2026-12-19';
  const base = {
    openedAt: new Date(day + 'T11:00:00+08:00'),
    customerUserId: 9,
    dispatches: [],
    payments: [],
    refunds: [],
  };
  const records = [
    { ...base, id: 1, balanceReservationStatus: 'HELD' },
    { ...base, id: 2, balanceReservationStatus: 'RELEASED' },
    {
      ...base,
      id: 3,
      status: 'REFUNDED',
      paidAmount: 100,
      payments: [{ channel: 'BALANCE', amount: 100, id: 11 }],
      refunds: [{ amount: 100 }],
    },
  ];
  const entries = [
    {
      orderId: 3,
      userId: 9,
      sourceId: 11,
      sourceType: 'ORDER_PAYMENT_BALANCE',
      amount: 100,
      direction: 'OUT',
    },
    {
      orderId: null,
      userId: 9,
      sourceId: 3,
      sourceType: 'ORDER_REFUND',
      amount: 100,
      direction: 'IN',
    },
    {
      orderId: 3,
      userId: 8,
      sourceId: 1,
      bizType: 'SETTLEMENT_EARNING_BASE',
      amount: 80,
      status: 'REVERSED',
    },
  ];
  const report = storedReport(day, records as any, entries as any);
  expect(report.items.map((x) => x.net)).toEqual([0, 0, 0]);
  expect(report.items[2]).toMatchObject({ gap: 0, service: 0, issues: [] });
});

it('connects unresolved orders across months without leaking identifiers or mixing members', async () => {
  const { crossDayLinks } = await import('./sqb-follow');
  const items = new Map(
    [1, 2, 3, 4].map((id) => [
      String(id),
      {
        day: id === 1 ? '2026-10-01' : '2026-12-19',
        row: { status: 'systemOnly', receipt: { orderId: id } } as Row,
      },
    ]),
  );
  const links = crossDayLinks(
    items,
    [1, 2, 3, 4].map((id) => ({
      id,
      customerUserId: id === 2 ? 1 : id === 4 ? null : id,
      customerGameId: '123456789',
    })),
  );
  expect(links.get('1')).toEqual([
    { caseId: '2', basis: '同一会员' },
    { caseId: '4', basis: '准确游戏 ID 相同' },
  ]);
  expect(links.has('3')).toBe(false);
  expect(JSON.stringify([...links])).not.toContain('123456789');
});
it('12/20 isolates three provisional combinations, without closing a receipt or reusing cash', () => {
  const day = '2026-12-20';
  const { order, flow, rows, check } = replay(day);
  const extra = (row: Row, t: string) => {
    rows.push({
      status: 'systemOnly',
      receipt: {
        ...row.receipt,
        time: day + ' ' + t,
        kind: 'SUPPLEMENT',
        id: 'SUPPLEMENT:' + row.receipt.orderId,
      },
    });
  };
  const first = order(1, 78, '19:35:18');
  extra(first.row, '22:26:05');
  extra(order(2, 88, '22:23:57').row, '23:56:09');
  extra(order(3, 68, '22:24:07').row, '23:55:57');
  const prior = order(4, 214, '00:14:38');
  prior.m.openedAt = new Date('2026-12-19T17:42:48+08:00');
  prior.row.receipt.kind = 'SUPPLEMENT';
  prior.row.receipt.id = 'SUPPLEMENT:4';
  for (const [id, cents, t] of [
    [1, 14400, '00:44:06'],
    [2, 100, '00:45:00'],
  ] as const)
    rows.push({
      status: 'systemOnly',
      receipt: {
        id: 'RECHARGE:' + id,
        serial: 'RC' + id,
        cents,
        time: day + ' ' + t,
        refs: [],
        kind: 'RECHARGE',
        channelLabel: '人工线下收款',
        staff: '',
      },
    });
  flow(156, '23:55:17');
  flow(156, '22:17:50');
  flow(67, '22:23:36');
  flow(145, '00:37:01');
  rows[rows.length - 1].refundTrace = {
    payment: { key: 'p', ref: 'p', day, time: day + ' 00:37:01', cents: 50900 },
    net: 14500,
    returned: 36400,
    refunds: [
      { key: 'r', ref: 'r', day, time: day + ' 13:27:31', cents: -36400 },
    ],
    evidence: '原流水和通道一致',
  };
  order(5, 178, '01:14:33');
  flow(20, '01:12:16');
  flow(158, '01:11:05');
  order(6, 199, '16:02:37');
  order(7, 108, '16:00:29', 6);
  flow(307, '17:12:03');
  order(8, 199, '14:24:54');
  order(9, 108, '13:30:56', 8);
  flow(307, '15:59:57');
  order(10, 138, '02:12:53');
  order(11, 552, '02:20:13', 10);
  flow(690, '02:10:58');
  order(12, 237, '02:47:17');
  flow(237, '00:07:54');
  const tasks = check(-303);
  const combined = tasks.filter((t) => !!t.bundle);
  expect(combined.reduce((sum, t) => sum + t.bundle.cents, 0)).toBe(45700);
  expect(
    combined
      .map((t) => [
        t.bundle.time.slice(11),
        t.bundle.targets.map((v) => v.cents),
      ])
      .sort(),
  ).toEqual([
    ['00:37:01', [14400, 100]],
    ['22:17:50', [7800, 7800]],
    ['23:55:17', [6800, 8800]],
  ]);
  expect(
    tasks
      .filter((t) => t.difference)
      .map((t) => t.difference)
      .sort((a, b) => a - b),
  ).toEqual([-21400, -8800, -100]);
  expect(tasks.filter((t) => !t.difference)).toHaveLength(8);
  expect(tasks.some((t) => t.title.includes('重复派单'))).toBe(false);
});
it('12/16 and 17 recognizes a full hourly bill plus another order only with a matching identity', () => {
  for (const mixed of [false, true]) {
    const { order, flow, rows, check } = replay(
      mixed ? '2026-12-16' : '2026-12-17',
    );
    const x = order(1, mixed ? 128 : 168, mixed ? '12:07:24' : '12:12:15');
    rows.push({
      status: 'systemOnly',
      receipt: {
        ...x.row.receipt,
        id: 'SUPPLEMENT:1',
        kind: 'SUPPLEMENT',
        time: mixed ? '2026-12-16 14:52:08' : '2026-12-17 17:35:22',
        cents: mixed ? 19200 : 33600,
      },
    });
    if (mixed) order(2, 108, '11:36:40', 1);
    flow(mixed ? 428 : 504, mixed ? '14:58:33' : '17:34:50');
    const tasks = check(0);
    expect(tasks[0].bundle.targets).toHaveLength(mixed ? 3 : 2);
    if (mixed) {
      x.m.customerGameId = '00000';
      expect(check(0).some((t) => t.bundle)).toBe(false);
    }
  }
});
it('withholds contested, reported and blocked combinations', () => {
  const { order, rows, flow } = replay('2026-12-20');
  const x = order(1, 78, '19:35:18');
  rows.push({
    status: 'systemOnly',
    receipt: {
      ...x.row.receipt,
      id: 'SUPPLEMENT:1',
      kind: 'SUPPLEMENT',
      time: '2026-12-20 22:26:05',
    },
  });
  flow(156, '22:17:50');
  const detect = () =>
    buildChecklist(
      '2026-12-20',
      rows,
      [],
      { cards: [], plan: [] } as any,
      [],
    ).filter((t) => t.bundle);
  expect(detect()).toHaveLength(1);
  x.row.mergeLocked = true;
  expect(detect()).toHaveLength(0);
  x.row.mergeLocked = false;
  rows[2].poolStale = true;
  expect(detect()).toHaveLength(0);
  rows[2].poolStale = false;
  flow(156, '22:17:54');
  expect(detect()).toHaveLength(0);
});

import { analyse } from './sqb-analysis';
import { identity, openRows, reviewedRows, Row } from './sqb-follow';
import { SqbController } from './sqb.controller';
const day = '2026-12-18';
const order = (id: number, cents: number, time = '12:00:00'): Row => ({
  status: 'systemOnly',
  receipt: {
    id: 'ORDER:' + id,
    orderId: id,
    time: day + ' ' + time,
    cents,
    serial: 'ord' + id,
    refs: [],
    staff: 'A',
    kind: 'INITIAL',
  },
});
const bill = (
  key: string,
  cents: number,
  time = '12:00:30',
  date = day,
): Row => ({
  status: 'billOnly',
  bill: { key, day: date, time: date + ' ' + time, cents, refs: [key], fee: 0 },
});
const meta = [1, 2, 3].map((id) => ({
  id,
  customerGameId: '88888888',
  openedAt: new Date(day),
  projectSnapshot: { name: 'A' },
}));
const merged = [order(1, 25800), order(2, 25800), bill('a', 51600)];
describe('statement evidence', () => {
  it('keeps equal sums as suggestions, avoids double warnings and hides client IDs', () => {
    const res = analyse(day, merged, meta);
    expect(res.cards).toMatchObject([
      { kind: 'combine', confirmable: true, difference: 0 },
    ]);
    expect(JSON.stringify(res)).not.toContain('88888888');
    expect(res.negative).toBe(-51600);
    expect(res.positive).toBe(51600);
    expect(
      analyse(day, merged, []).cards.some((c) => c.kind === 'combine'),
    ).toBe(false);
    expect(
      analyse(day, merged, meta, [], new Set([identity(day, merged[0])]))
        .cards[0].confirmable,
    ).toBe(false);
  });
  it('flags overlapping splits and ignores refunds and occupied bills', () => {
    const rows = [
      order(1, 58800),
      bill('a', 20000),
      bill('b', 38800),
      bill('c', 38800),
      bill('refund', -38800),
      {
        ...bill('used', 38800),
        status: 'reviewed',
        decision: {
          id: 1,
          lineKey: 'used',
          receiptId: null,
          operatorId: 8,
          reason: 'test',
        },
      },
    ];
    expect(
      analyse(day, rows, meta).cards.filter((c) => c.kind === 'split'),
    ).toMatchObject([{ conflict: true }, { conflict: true }]);
    expect(
      analyse(day, [order(1, 58800), bill('a', 20000)], meta).cards[0],
    ).toMatchObject({ kind: 'short', confirmable: false, difference: -38800 });
  });
  it('isolates duplicate evidence and adjacent day receipts from totals', () => {
    const row = order(1, 39500);
    const other = {
      ...bill('old', 39500),
      ...order(2, 39500),
      status: 'offset',
    };
    const res = analyse(day, [row, other], meta, [
      bill('next', 39500, '09:00:00', '2026-12-19'),
    ]);
    expect(res.difference).toBe(-39500);
    expect(res.cards).toMatchObject([
      { kind: 'duplicate', confirmable: false, related: [{ orderId: 2 }] },
      { kind: 'later', confirmable: false },
    ]);
  });
  it('distinguishes multiple leads for one discrepancy without counting it twice', () => {
    const source = order(1, 3000);
    const linked = [2, 3].map((id) => ({
      ...order(id, 3000),
      ...bill('paid' + id, 3000),
      status: 'offset',
    }));
    const result = analyse(day, [source, ...linked], meta, [
      bill('next1', 3000, '10:00:00', '2026-12-19'),
      bill('next2', 3000, '10:30:00', '2026-12-19'),
    ]);
    expect(result.cards).toHaveLength(4);
    expect(new Set(result.cards.map((c) => c.id)).size).toBe(4);
    const shown = result.cards.filter((c) => result.plan.includes(c.id));
    expect(shown).toHaveLength(1);
    expect(shown[0].difference).toBe(-3000);
  });
  it('never clears unequal groups or altered members', () => {
    const rows = [order(1, 50400), order(2, 32000), bill('b', 84000)];
    expect(analyse(day, rows, meta).cards[0]).toMatchObject({
      difference: 1600,
      confirmable: false,
    });
    const events = [
      { action: 'bundle', day, snapshot: { members: merged } },
    ] as any;
    const reviewed = merged.map((r, i) => ({
      ...r,
      decision: {
        id: i,
        lineKey: r.bill?.key || null,
        receiptId: r.receipt?.id || null,
        operatorId: 4,
        reason: 'confirmed',
      },
    }));
    const result = reviewedRows(reviewed, events);
    expect(openRows(result)).toHaveLength(0);
    expect(analyse(day, result, meta)).toMatchObject({
      negative: 0,
      positive: 0,
      cards: [],
    });
    expect(
      openRows(
        reviewedRows(
          [
            { ...reviewed[0], receipt: order(1, 20000).receipt },
            ...reviewed.slice(1),
          ],
          events,
        ),
      ),
    ).toHaveLength(3);
  });
  it('requires fresh analysis, exact voucher numbers and a transactional audit record', async () => {
    const createMany = jest.fn(),
      create = jest.fn();
    const db: any = {
      sqbReview: { createMany },
      sqbFollowUp: { create, findMany: async () => [] },
      $transaction: jest.fn((fn) => fn(db)),
    };
    const c = new SqbController(db, {} as any);
    const rows = [order(1, 58800), bill('a', 20000), bill('b', 38800)];
    const result = analyse(day, rows, meta);
    const check = jest
      .spyOn(c, 'analysis')
      .mockResolvedValue({ ...result, checklist: [] });
    const actor = { user: { userId: 5 } },
      input = {
        day,
        id: result.cards[0].id,
        note: '凭证已核对',
        references: ['a', 'b'],
      };
    await expect(
      c.confirmGroup(actor, { ...input, references: ['a', 'a'] }),
    ).rejects.toThrow();
    await expect(
      c.confirmGroup(actor, { ...input, note: '' }),
    ).rejects.toThrow();
    check.mockResolvedValueOnce({
      ...analyse(day, rows.slice(0, 2), meta),
      checklist: [],
    });
    await expect(c.confirmGroup(actor, input)).rejects.toThrow();
    expect(db.$transaction).not.toHaveBeenCalled();
    await c.confirmGroup(actor, input);
    expect(createMany.mock.calls[0][0].data).toHaveLength(3);
    expect(create.mock.calls[0][0].data).toMatchObject({
      action: 'bundle',
      operatorId: 5,
    });
    createMany.mockRejectedValueOnce({ code: 'P2002' });
    await expect(c.confirmGroup(actor, input)).rejects.toThrow(
      '已被其他人处理',
    );
  });
});

// De-identified residual amounts and timing. Membership labels only, no customer IDs.
it('replays Dec 18 residuals without counting a suspected joint payment twice', () => {
  const inputs: [number, string, number][] = [
    [395, '15:29:51', 1],
    [588, '04:17:04', 2],
    [320, '22:00:06', 3],
    [504, '22:00:20', 3],
    [258, '01:28:06', 4],
    [258, '01:30:30', 4],
    [176, '15:57:46', 5],
    [588, '15:57:04', 5],
    [234, '21:05:32', 6],
    [264, '21:08:02', 6],
    [199, '15:12:45', 7],
    [108, '15:25:49', 8],
    [395, '03:48:30', 1],
    [108, '14:21:36', 7],
  ];
  const orders = inputs.map(([value, time], i) =>
    order(i + 1, value * 100, time),
  );
  orders[0].receipt.kind = 'SUPPLEMENT';
  const metadata = inputs.map(([, , label], i) => ({
    id: i + 1,
    openedAt: new Date(i === 0 ? '2026-12-17' : day),
    customerGameId: String(100000 + label),
    projectSnapshot: {},
  }));
  const results = analyse(
    day,
    [
      ...orders.slice(0, 12),
      { ...orders[12], ...bill('prior', 39500, '03:34:23'), status: 'offset' },
      { ...orders[13], ...bill('alt', 10800, '14:49:49'), status: 'ambiguous' },
      bill('a', 51600, '01:27:43'),
      bill('b', 20000, '04:16:56'),
      bill('c', 30700, '15:14:00'),
      bill('d', 76400, '18:05:39'),
      bill('e', 49800, '20:29:12'),
      bill('f', 84000, '21:42:19'),
    ],
    metadata,
  );
  expect(results).toMatchObject({
    difference: -76700,
    negative: -389200,
    positive: 312500,
  });
  const exact = results.cards.filter((c) => c.confirmable && !c.conflict);
  expect(exact.map((c) => c.bills[0].cents).sort((a, b) => a - b)).toEqual([
    30700, 49800, 51600, 76400,
  ]);
  expect(exact.find((c) => c.kind === 'different').related[0].orderId).toBe(14);
  expect(
    results.cards
      .filter((c) => c.difference)
      .map((c) => c.difference)
      .sort((a, b) => a - b),
  ).toEqual([-39500, -38800, 1600]);
  expect(results.cards.find((c) => c.kind === 'duplicate')).toMatchObject({
    related: [{ orderId: 13 }],
    confirmable: false,
  });
});
describe('late manual confirmation', () => {
  it('looks across the day without clearing a single receipt', () => {
    const rows = [order(1, 12000, '22:15:00'), bill('a', 12000, '10:15:00')];
    const r = analyse(
      day,
      rows,
      meta,
      [],
      new Set(),
      new Map([[1, day + ' 09:00:00']]),
    );
    expect(r.cards).toMatchObject([
      { kind: 'delayed', confirmable: true, difference: 0 },
    ]);
    expect(r.cards[0].reason).toContain('12 小时');
    expect(r.cards[0].orders[0].assigned).toContain('09:00');
    expect(openRows(rows)).toHaveLength(2);
  });
  it('prefers a payment during service and never uses the same bill twice', () => {
    const rows = [
      order(1, 12000, '22:15:00'),
      order(2, 12000, '16:20:00'),
      bill('a', 12000, '14:15:00'),
    ];
    const r = analyse(
      day,
      rows,
      [],
      [],
      new Set(),
      new Map([
        [1, day + ' 13:00:00'],
        [2, day + ' 16:15:00'],
      ]),
    );
    const picked = r.cards.filter((c) => r.plan.includes(c.id));
    expect(picked.filter((c) => c.bills.length)).toHaveLength(1);
    expect(picked.find((c) => c.kind === 'delayed').orders[0].orderId).toBe(1);
    expect(picked.reduce((s, c) => s + c.difference, 0)).toBe(-12000);
  });
  it('includes installments arriving hours before confirmation', () => {
    const r = analyse(
      day,
      [
        order(1, 60000, '19:00:00'),
        bill('a', 40000, '11:30:00'),
        bill('b', 20000, '15:20:00'),
      ],
      meta,
      [],
      new Set(),
      new Map([[1, day + ' 11:00:00']]),
    );
    expect(r.cards[0].kind).toBe('split');
  });
});

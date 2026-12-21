import { identity, type Row } from './sqb-follow';
import type { Receipt } from './sqb-match';

const seconds = (at: string) =>
  Date.parse(at.replace(' ', 'T') + '+08:00') / 1000;
const currency = (v: number) => '¥' + (v / 100).toFixed(2);
const canonical = (id: string) => id.replace(/^INITIAL:(\d+)$/, 'ORDER:$1');

// Use the time of each supplement, never the original dispatch time of another round.
export function combinationKind(pair: Receipt[], at: string) {
  if (pair.length !== 2) return;
  const [x, y] = pair;
  const spread = Math.abs(seconds(x.time) - seconds(y.time));
  const gaps = pair.map((r) => Math.abs(seconds(at) - seconds(r.time)));
  const far = Math.max(...gaps),
    near = Math.min(...gaps);
  if (!Number.isFinite(far)) return;
  if (
    pair.every((t) => t.kind === 'RECHARGE' && /^RECHARGE:\d+$/.test(t.id)) &&
    spread <= 300 &&
    far <= 900
  )
    return {
      title: '两笔充值可能合付',
      reason:
        '核对两笔充值的会员归属及付款人。仅核对已入账充值，不会增加余额。',
      distance: far,
    };
  if (!x.orderId || !y.orderId) return;
  if (
    x.orderId === y.orderId &&
    pair.some((t) => t.kind === 'SUPPLEMENT') &&
    pair.every((t) => ['INITIAL', 'SUPPLEMENT'].includes(t.kind)) &&
    near <= 1800 &&
    far <= 12 * 3600
  )
    return {
      title: pair.some((t) => t.kind === 'INITIAL')
        ? '同单首款与补收可能合付'
        : '同一订单多次补收可能合付',
      reason: '同一订单的不同收款记录，核实是否一次结清。',
      distance: near,
    };
  if (
    x.orderId !== y.orderId &&
    pair.every((t) => t.kind === 'SUPPLEMENT') &&
    spread <= 180 &&
    far <= 300
  )
    return {
      title: '多单补收可能合付',
      reason:
        '两次补收相隔 ' +
        spread +
        ' 秒。不同订单可能由同一人代付，需逐单核实付款人。',
      distance: far,
    };
}

export function suggestBundles(
  day: string,
  rows: Row[],
  locked = new Set<string>(),
  owners: Map<
    number,
    { customerGameId?: string; customerUserId?: number }
  > = new Map(),
) {
  const open = rows.filter(
    (r) =>
      !r.decision &&
      !r.poolStale &&
      !r.exchangeStale &&
      !r.poolUsed &&
      !r.mergeLocked &&
      !r.refundTrace?.block &&
      !locked.has(identity(day, r)),
  );
  const targets = open.filter((r) => {
    const t = r.receipt;
    return (
      r.status === 'systemOnly' &&
      !r.bill &&
      t?.time.startsWith(day) &&
      t.cents > 0 &&
      !t.refundStatus &&
      !['收钱吧在线收款', '会员储值', '小程序微信支付'].includes(
        t.channelLabel,
      ) &&
      !['REFUNDED', 'CANCELLED', 'ARCHIVED'].includes(t.orderStatus) &&
      (t.kind === 'RECHARGE'
        ? /^RECHARGE:\d+$/.test(t.id) && t.channelLabel === '人工线下收款'
        : t.orderId && ['INITIAL', 'SUPPLEMENT'].includes(t.kind))
    );
  });
  const payments = open.filter(
    (r) =>
      r.status === 'billOnly' &&
      !r.receipt &&
      !r.candidates?.length &&
      r.bill?.day === day &&
      r.bill.refs[0] &&
      r.bill.cents > 0,
  );
  const byAmount = new Map<number, Row[]>();
  for (const r of targets) {
    const n = r.receipt.cents;
    if (!byAmount.has(n)) byAmount.set(n, []);
    byAmount.get(n).push(r);
  }
  // Build whole hourly orders first. Never arbitrarily select a subset of
  // supplements to force the total, or use game names as proof of identity.
  const byOrder = new Map<number, Row[]>();
  for (const row of targets) {
    const id = row.receipt.orderId;
    if (!id) continue;
    if (!byOrder.has(id)) byOrder.set(id, []);
    byOrder.get(id).push(row);
  }
  const hourly = [...byOrder.values()].filter(
    (group) =>
      group.length >= 2 &&
      group.length <= 6 &&
      group.some((r) => r.receipt.kind === 'SUPPLEMENT') &&
      group.some((r) => r.receipt.kind === 'INITIAL'),
  );
  const proposals = payments.flatMap((payment) => {
    const b = payment.bill;
    const candidates = targets.flatMap((a) =>
      (byAmount.get(b.cents - a.receipt.cents) || [])
        .filter((c) => canonical(c.receipt.id) > canonical(a.receipt.id))
        .map((c) => [a, c]),
    );
    for (const group of hourly) {
      const left = b.cents - group.reduce((n, r) => n + r.receipt.cents, 0);
      if (left === 0 && group.length > 2) candidates.push(group);
      for (const extra of byAmount.get(left) || []) {
        if (
          extra.receipt.kind !== 'INITIAL' ||
          extra.receipt.orderId === group[0].receipt.orderId
        )
          continue;
        const x = owners.get(group[0].receipt.orderId),
          y = owners.get(extra.receipt.orderId);
        const game = x?.customerGameId?.trim();
        if (
          !/^\d{5,32}$/.test(game || '') ||
          /^0+$/.test(game) ||
          game !== y?.customerGameId?.trim() ||
          (x.customerUserId &&
            y.customerUserId &&
            x.customerUserId !== y.customerUserId)
        )
          continue;
        candidates.push([...group, extra]);
      }
    }
    return candidates.flatMap((group) => {
      const pair = group.sort((u, v) =>
        u.receipt.time.localeCompare(v.receipt.time),
      );
      const ts = pair.map((r) => r.receipt);
      const gaps = ts.map((t) => Math.abs(seconds(t.time) - seconds(b.time)));
      const mixed = new Set(ts.map((t) => t.orderId)).size > 1;
      const match =
        ts.length === 2
          ? combinationKind(ts, b.time)
          : Math.min(...gaps) <= 1800 && Math.max(...gaps) <= 12 * 3600
            ? {
                title: mixed
                  ? '同客户多单与补收可能合付'
                  : '同单首款与多次补收可能合付',
                reason: mixed
                  ? '准确游戏 ID 一致，含小时单首款、补收和另一订单。请查付款凭证是否覆盖全部项目。'
                  : '同一订单的多次收款共用一笔付款，需核实凭证。',
                distance: Math.min(...gaps),
              }
            : undefined;
      if (!match) return [];
      const members = [...pair, payment];
      const seed = {
        day,
        serial: [...new Set(ts.map((r) => r.serial))].join('、'),
        time: b.time,
        cents: b.cents,
        receiptId: canonical(ts[0].id),
        flows: [
          { lineKey: b.key, cents: b.cents, time: b.time, ref: b.refs[0] },
        ],
        targets: ts.map((t) => ({
          receiptId: canonical(t.id),
          serial: t.serial,
          cents: t.cents,
          time: t.time,
          kind: t.kind,
        })),
      };
      return [
        {
          members,
          seed,
          title: match.title,
          score: match.distance,
          reasons: [
            ts.map((t) => currency(t.cents)).join(' + ') +
              ' = ' +
              currency(b.cents) +
              '，流水尾号 ' +
              b.refs[0].slice(-6) +
              '。',
            match.reason,
            '付款与各条登记时间分别相差 ' +
              ts
                .map((t) => Math.abs(seconds(t.time) - seconds(b.time)) + ' 秒')
                .join('、') +
              '。金额和时间仅作线索。',
          ],
        },
      ];
    });
  });
  // Do not silently choose between nearly indistinguishable payments.
  const best = new Map<Row, number>();
  for (const p of proposals)
    for (const m of p.members)
      best.set(m, Math.min(best.get(m) ?? Infinity, p.score));
  const contenders = new Map<Row, number>();
  for (const p of proposals)
    for (const m of p.members)
      if (p.score <= best.get(m) + 30)
        contenders.set(m, (contenders.get(m) || 0) + 1);
  return proposals.filter((p) =>
    p.members.every((m) => best.get(m) === p.score && contenders.get(m) === 1),
  );
}

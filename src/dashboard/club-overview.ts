import {
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { clubFunds } from '../finance/operations-report';
import { shanghaiReceiptDay } from '../finance/receipt-reconciliation';

export type ClubActor = {
  userType?: string;
  roleName?: string;
  permissions?: string[];
};
export function clubScope(user: ClubActor) {
  const role = user.roleName?.trim().toUpperCase();
  const admin = user.userType === 'SUPER_ADMIN' || role === 'SUPER_ADMIN';
  const can = (key: string) =>
    admin || user.permissions?.includes(key) === true;
  if (
    !can('performance:club:view') &&
    role !== 'STORE_MANAGER' &&
    role !== '店长'
  )
    throw new ForbiddenException('无经营总览权限');
  return {
    funds: can('finance:dashboard:view'),
    members: can('users:member:page'),
    reviews: can('orders:list:page'),
    complaints: can('orders:list:page') || can('orders:complaints:page'),
  };
}
const hour = 3600000,
  day = 24 * hour;
export function clubRange(period: string, now: Date) {
  if (!['day', 'week', 'month'].includes(period))
    throw new BadRequestException('经营周期无效');
  const local = new Date(+now + 8 * hour);
  const midnight = Date.parse(shanghaiReceiptDay(now) + 'T00:00:00+08:00');
  const start =
    midnight -
    day *
      (period === 'day'
        ? 0
        : period === 'week'
          ? (local.getUTCDay() + 6) % 7
          : local.getUTCDate() - 1);
  const prev =
    period === 'month'
      ? Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - 1, 1) - 8 * hour
      : start - (period === 'day' ? day : 7 * day);
  const end = +now + 1,
    prevEnd = Math.min(start, prev + end - start),
    step = period === 'day' ? hour : day;
  return {
    current: { gte: new Date(start), lt: new Date(end) },
    previous: { gte: new Date(prev), lt: new Date(prevEnd) },
    step,
  };
}
const valid: Prisma.OrderWhereInput = {
  isTestPayment: false,
  status: { notIn: ['DRAFT', 'WAIT_PAYMENT', 'CANCELLED'] },
  OR: [
    { orderSource: null },
    { orderSource: { not: 'LOCAL_TOURNAMENT_DEMO' } },
  ],
};
const finished: OrderStatus[] = [
  'COMPLETED',
  'REVIEWED',
  'WAIT_REVIEW',
  'WAIT_AFTERSALE',
  'AFTERSALE_DONE',
];
const stateFields = {
  createdAt: true,
  status: true,
  isPaid: true,
  isGifted: true,
  revisitStatus: true,
} satisfies Prisma.OrderSelect;
const select = {
  ...stateFields,
  projectId: true,
  orderSource: true,
  project: {
    select: {
      name: true,
      type: true,
      billingMode: true,
      gameType: true,
      category: true,
    },
  },
} satisfies Prisma.OrderSelect;
type Row = Prisma.OrderGetPayload<{ select: typeof select }>;
type Range = { gte: Date; lt: Date };
export function totals(
  rows: Prisma.OrderGetPayload<{ select: typeof stateFields }>[],
  range: Range,
  step: number,
) {
  const trend: number[] = Array(
    Math.ceil((+range.lt - +range.gte) / step),
  ).fill(0);
  let completed = 0,
    paid = 0,
    refunded = 0,
    revisited = 0;
  for (const r of rows) {
    trend[Math.floor((+r.createdAt - +range.gte) / step)]++;
    if (finished.includes(r.status)) completed++;
    if (r.status === 'REFUNDED') refunded++;
    else if (r.isPaid && !r.isGifted) paid++;
    if (r.revisitStatus !== 'NOT_REVISITED') revisited++;
  }
  return { orders: rows.length, completed, paid, refunded, revisited, trend };
}
function labels(raw?: string) {
  const map = new Map<string, string>();
  const visit = (items: any[]) => {
    if (Array.isArray(items))
      for (const v of items) {
        if (v?.id || v?.value)
          map.set(
            String(v.id || v.value),
            String(v.name || v.label || v.value),
          );
        visit(v?.children);
      }
  };
  try {
    visit(JSON.parse(raw || '[]'));
  } catch {
    /* Historical configurations can lack a category dictionary. */
  }
  return map;
}
export function composition(rows: Row[], tree?: string, options?: string) {
  const names = labels(tree),
    sources = labels(options);
  for (const [key, text] of Object.entries({
    LIVE_LUCKY_BAG_GIFT: '直播间福袋赠送',
    CUSTOMER_SERVICE_MANUAL: '客服手动派单',
    MINIAPP_SELF_SERVICE: '小程序自助下单',
    STORE_PENDING_SETTLEMENT: '门店待结算',
    TUTU_PLATFORM: '突突平台',
    THIRD_PARTY_TRANSFER: '第三方转单',
    OFFICIAL_ACCOUNT: '公众号下单',
  }))
    if (!sources.has(key)) sources.set(key, text);
  const group = (field: (row: Row) => string) => {
    const map = new Map<string, number>();
    for (const row of rows) {
      const key = field(row);
      map.set(key, (map.get(key) || 0) + 1);
    }
    return Array.from(map, ([name, count]) => ({ name, count })).sort(
      (a, b) => b.count - a.count,
    );
  };
  const category = (key: string | null) =>
    key ? names.get(key) || (key.startsWith('gc_') ? '未分类' : key) : '未分类';
  const types: Record<string, string> = {
    GUARANTEED: '保底单',
    BASE: '保底单',
    HOURLY: '小时单',
    MODE_PLAY: '玩法单',
  };
  const products = new Map<
    number,
    {
      id: number;
      name: string;
      category: string;
      count: number;
      paid: number;
      completed: number;
    }
  >();
  for (const r of rows) {
    const id = r.projectId;
    const item = products.get(id) || {
      id,
      name: r.project.name,
      category: category(r.project.category),
      count: 0,
      paid: 0,
      completed: 0,
    };
    item.count++;
    if (r.isPaid && !r.isGifted && r.status !== 'REFUNDED') item.paid++;
    if (finished.includes(r.status)) item.completed++;
    products.set(id, item);
  }
  return {
    types: group((r) =>
      r.project.type === 'EXPERIENCE'
        ? '体验单'
        : types[r.project.billingMode] || '其他',
    ),
    games: group((r) => category(r.project.gameType)),
    sources: group((r) =>
      r.orderSource ? sources.get(r.orderSource) || r.orderSource : '未标注',
    ),
    products: [...products.values()].sort(
      (a, b) => b.paid - a.paid || b.count - a.count || a.id - b.id,
    ),
  };
}
async function team(db: PrismaService, range: Range) {
  const [staff, dispatch, times] = await Promise.all([
    db.orderParticipant.groupBy({
      by: ['userId'],
      where: {
        acceptedAt: range,
        rejectedAt: null,
        dispatch: { order: valid },
      },
      _count: { _all: true },
    }),
    db.userLog.groupBy({
      by: ['userId'],
      where: {
        createdAt: range,
        user: { userType: 'CUSTOMER_SERVICE' },
        targetType: 'ORDER',
        action: {
          in: [
            'ASSIGN_DISPATCH',
            'CREATE_NEW_DISPATCH_AND_SET_PARTICIPANTS',
            'UPDATE_DISPATCH_PARTICIPANTS',
          ],
        },
      },
      _count: { _all: true },
    }),
    db.orderDispatch.findMany({
      where: { acceptedAllAt: range, assignedAt: { not: null }, order: valid },
      select: { acceptedAllAt: true, assignedAt: true },
    }),
  ]);
  const top = (list: typeof staff) =>
    list
      .sort((a, b) => b._count._all - a._count._all || a.userId - b.userId)
      .slice(0, 5);
  const people = await db.user.findMany({
    where: {
      id: { in: [...top(staff), ...top(dispatch)].map((r) => r.userId) },
    },
    select: { id: true, name: true },
  });
  const rank = (list: typeof staff) =>
    top(list).map((r) => ({
      name: people.find((p) => p.id === r.userId)?.name || '未命名',
      count: r._count._all,
    }));
  const durations = times.flatMap((t) =>
    t.acceptedAllAt && t.assignedAt && t.acceptedAllAt >= t.assignedAt
      ? [+t.acceptedAllAt - +t.assignedAt]
      : [],
  );
  return {
    staff: rank(staff),
    dispatch: rank(dispatch),
    people: staff.length,
    rounds: staff.reduce((n, s) => n + s._count._all, 0),
    minutes: durations.length
      ? durations.reduce((a, b) => a + b, 0) / durations.length / 60000
      : null,
  };
}
export async function clubOverview(
  db: PrismaService,
  user: ClubActor,
  period: string,
  now = new Date(),
) {
  const scope = clubScope(user);
  const { current, previous, step } = clubRange(period, now);
  const start = shanghaiReceiptDay(current.gte),
    today = shanghaiReceiptDay(now);
  const queue = (status: OrderStatus) =>
    db.order.count({ where: { ...valid, status } });
  const [
    rows,
    prior,
    configs,
    staff,
    waiting,
    accepting,
    pending,
    performance,
    members,
    reviews,
    complaints,
    funds,
  ] = await Promise.all([
    db.order.findMany({ where: { ...valid, createdAt: current }, select }),
    db.order.findMany({
      where: { ...valid, createdAt: previous },
      select: stateFields,
    }),
    db.systemConfig.findMany({
      where: { key: { in: ['goods_category_tree', 'order_source_options'] } },
      select: { key: true, value: true },
    }),
    db.user.groupBy({
      by: ['workStatus'],
      where: {
        userType: 'STAFF',
        staffEmploymentStatus: 'ACTIVE',
        status: 'ACTIVE',
      },
      _count: { _all: true },
    }),
    queue('WAIT_ASSIGN'),
    queue('WAIT_ACCEPT'),
    queue('COMPLETED_PENDING_CONFIRM'),
    team(db, current),
    scope.members
      ? db.user.count({
          where: { userType: 'REGISTERED_USER', createdAt: current },
        })
      : undefined,
    scope.reviews
      ? db.productReview.groupBy({
          by: ['score'],
          where: { createdAt: current, order: valid },
          _count: { _all: true },
        })
      : undefined,
    scope.complaints
      ? Promise.all([
          db.complaintWorkOrder.count({ where: { createdAt: current } }),
          db.complaintWorkOrder.count({ where: { status: 'PENDING_REVIEW' } }),
        ])
      : undefined,
    scope.funds
      ? clubFunds(db, start, today).catch(() => {
          Logger.warn('资金汇总读取失败', 'ClubOverview');
          return null;
        })
      : undefined,
  ]);
  const counts = (key: string) =>
    staff.find((s) => s.workStatus === key)?._count._all || 0;
  const config = (key: string) => configs.find((c) => c.key === key)?.value;
  const n = reviews?.reduce((a, b) => a + b._count._all, 0) || 0;
  return {
    period,
    now: now.toISOString(),
    start,
    previousStart: shanghaiReceiptDay(previous.gte),
    previousEnd: new Date(+previous.lt - 1).toISOString(),
    live: {
      idle: counts('IDLE'),
      working: counts('WORKING'),
      resting: counts('RESTING'),
      waiting,
      accepting,
      pending,
    },
    current: totals(rows, current, step),
    previous: totals(prior, previous, step),
    ...composition(
      rows,
      config('goods_category_tree'),
      config('order_source_options'),
    ),
    team: performance,
    members,
    complaints: complaints && {
      created: complaints[0],
      pending: complaints[1],
    },
    reviews: reviews && {
      count: n,
      average: n
        ? reviews.reduce((a, b) => a + b.score * b._count._all, 0) / n
        : null,
      good: reviews.reduce((a, b) => a + (b.score >= 4 ? b._count._all : 0), 0),
    },
    funds,
  };
}

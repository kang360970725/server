import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { MemberService } from '../member/member.service';
import { analyse } from './sqb-analysis';
import { verifyMergeOrders } from './sqb-combine';
import type { Case, Reviewer } from './sqb-duplicate';
import { identity, type Row } from './sqb-follow';
import type { Receipt } from './sqb-match';
import { firstDispatches } from './sqb-offset';

type Db = Prisma.TransactionClient;
export type BalanceCase = Case & { cardId?: string; memberCode?: string };
export type BalanceRequest = BalanceCase & {
  mode: 'note' | 'credit' | 'income';
  token: string;
  note: string;
  reference: string;
  confirmed: boolean;
};
export type BalanceSummary = {
  claim?: string;
  gameId: string;
  cents: number;
  serials: string[];
  memberCode?: string;
  rechargeNo?: string;
};
const admin = (u: Reviewer) =>
  [u?.roleName, u?.userType].some(
    (t) => t?.trim().toUpperCase() === 'SUPER_ADMIN',
  );
export function canCredit(u?: Reviewer) {
  return (
    !!u?.userId &&
    (admin(u) ||
      (Array.isArray(u.permissions) &&
        ['finance:expense:manage', 'users:member:recharge:button'].every((p) =>
          u.permissions?.includes(p),
        )))
  );
}
export function requireBalanceAccess(u: Reviewer, credit: boolean) {
  if (
    !u?.userId ||
    (!admin(u) &&
      (!Array.isArray(u.permissions) ||
        !u.permissions.includes('finance:expense:manage')))
  )
    throw new ForbiddenException('需要财务管理权限');
  if (credit && !canCredit(u))
    throw new ForbiddenException('充值还需会员手动充值权限');
}
const reject = (): never => {
  throw new ConflictException('流水、订单或余额记录有变化，请刷新后重新核查');
};

async function resolveMember(
  db: Db,
  gameId: string,
  linked: number | undefined,
  code: string,
) {
  const cards = !gameId
    ? []
    : await db.memberGameCard.findMany({
        where: { gameUniqueId: gameId },
        select: { userId: true },
      });
  const ids = new Set(cards.map((c) => c.userId));
  if (linked) ids.add(linked);
  if (ids.size > 1)
    return {
      warning: '同一游戏 ID 对应多个账户，请先核对归属，暂时只能留存余额',
    };
  const known = [...ids][0];
  if (!known && !code) return {};
  const profile = await db.memberProfile.findUnique({
    where: known ? { userId: known } : { memberCode: code },
    select: {
      memberCode: true,
      userId: true,
      user: {
        select: { name: true, phone: true, status: true, userType: true },
      },
    },
  });
  if (
    !profile ||
    (code && profile.memberCode !== code) ||
    profile.user.status !== 'ACTIVE' ||
    profile.user.userType !== 'REGISTERED_USER'
  )
    return {
      warning: '未找到可用且归属一致的会员，请核对会员编号或先留存余额',
    };
  const { user, userId, memberCode } = profile;
  return {
    member: {
      userId,
      memberCode,
      label:
        (user.name?.slice(0, 1) || '客户') +
        '*** · 手机尾号 ' +
        user.phone.slice(-4),
      evidence: linked
        ? '订单已绑定会员'
        : known
          ? '会员游戏卡匹配'
          : '手动核对会员编号',
    },
  };
}

// Only the original statement and current order receipts determine funds.
// A later transfer must use the same group, amount and statement day.
export async function balanceOptions(
  db: Db,
  rows: Row[],
  u: Reviewer,
  input: BalanceCase,
) {
  const { day, caseId, version, cardId } = input;
  const code =
    typeof input.memberCode === 'string' ? input.memberCode.trim() : '';
  requireBalanceAccess(u, !!code);
  if (
    typeof caseId !== 'string' ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    code.length > 32
  )
    throw new BadRequestException('请核对待办和会员编号');
  const source = rows.find((r) => r.bill && identity(day, r) === caseId);
  const bill = source?.bill;
  if (!bill?.refs[0] || bill.cents <= 0 || bill.day !== day) return;
  if (source.refundTrace)
    throw new ConflictException('原款有关联退款，请按资金池净额复核');
  const last = await db.sqbFollowUp.findFirst({
    where: { caseId },
    orderBy: { version: 'desc' },
  });
  if (
    (last?.version || 0) !== version ||
    (last && !['investigate', 'balance_note'].includes(last.action))
  )
    return reject();
  const held = last?.action === 'balance_note';
  // An unallocated receipt can only be posted from its separately recorded claim.
  const prior = (last?.snapshot as unknown as { balance?: BalanceSummary })
    ?.balance;
  const claim = held
    ? prior?.claim
    : last?.action === 'investigate'
      ? ['会员充值', '预存款', '其他收入'].find(
          (c) => last.reference === '认领待核 · ' + c,
        )
      : undefined;
  if (claim && !held) {
    const original = (last.snapshot as unknown as Row)?.bill;
    if (
      !original ||
      original.key !== bill.key ||
      original.cents !== bill.cents ||
      original.time !== bill.time ||
      original.refs?.[0] !== bill.refs[0] ||
      source.receipt ||
      source.mergeLocked
    )
      return reject();
    if (
      rows.some(
        (r) =>
          r.receipt &&
          r.receipt.cents === bill.cents &&
          !r.decision &&
          !['matched', 'offset'].includes(r.status),
      )
    )
      throw new ConflictException(
        '当天还有同额收款待核实，请先排除订单或充值重复入账',
      );
  }
  if (
    !held &&
    (source.status !== 'billOnly' ||
      source.decision ||
      source.candidates?.length)
  )
    return;
  const ids = rows.flatMap((r) =>
    r.receipt?.orderId ? [r.receipt.orderId] : [],
  );
  const meta = await db.order.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      autoSerial: true,
      customerGameId: true,
      customerUserId: true,
      openedAt: true,
      projectSnapshot: true,
      updatedAt: true,
      isGifted: true,
      isPaid: true,
      isTestPayment: true,
      status: true,
      refunds: {
        where: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } },
        select: { id: true },
      },
    },
  });
  let receipts: Receipt[], selected: string;
  if (held) {
    if (
      !prior ||
      source.status !== 'grouped' ||
      source.groupKind !== 'customerBalance' ||
      source.groupId !== 'bundle:balance:' + bill.key
    )
      return reject();
    const group = rows.filter((r) => r.groupId === source.groupId);
    const note = group.find(
      (r) => r.receipt?.id === 'CREDIT:' + bill.key,
    )?.receipt;
    if (note?.kind !== 'BALANCE_NOTE' || note.cents !== prior.cents)
      return reject();
    receipts = group.flatMap((r) => (r.receipt?.orderId ? [r.receipt] : []));
    selected = source.groupId;
    if (claim && (claim !== '预存款' || receipts.length)) return reject();
  } else if (claim) {
    receipts = [];
    selected = 'claim:' + claim;
  } else {
    const cards = analyse(
      day,
      rows,
      meta,
      [],
      new Set(),
      await firstDispatches(db, rows),
    ).cards.filter(
      (c) =>
        ['combine', 'overpay'].includes(c.kind) &&
        c.difference > 0 &&
        c.bills.length === 1 &&
        c.bills[0].key === bill.key &&
        (!cardId || cardId === c.id),
    );
    if (cards.length !== 1) return;
    receipts = cards[0].orders;
    selected = cards[0].id;
  }
  const orders = receipts.map((r) => meta.find((o) => o.id === r.orderId));
  const gameId = claim ? '' : orders[0]?.customerGameId?.trim();
  const cents = bill.cents - receipts.reduce((n, r) => n + r.cents, 0);
  if (
    (!claim && (!/^\d{5,32}$/.test(gameId || '') || /^0+$/.test(gameId))) ||
    !Number.isSafeInteger(cents) ||
    cents <= 0 ||
    (held && (gameId !== prior.gameId || cents !== prior.cents)) ||
    orders.some(
      (o, i) =>
        !o ||
        o.customerGameId?.trim() !== gameId ||
        !o.isPaid ||
        o.isGifted ||
        o.isTestPayment ||
        o.autoSerial !== receipts[i].serial ||
        o.refunds.length ||
        ['CANCELLED', 'REFUNDED'].includes(o.status),
    )
  )
    return;
  const linked = [
    ...new Set(orders.map((o) => o.customerUserId).filter(Boolean)),
  ];
  if (linked.length > 1) return;
  if (!held) {
    const inUse = await db.sqbFollowUp.findFirst({
      where: {
        action: 'reported',
        OR: [
          {
            caseId: {
              in: receipts.map((receipt) =>
                identity(day, { receipt, status: '' }),
              ),
            },
          },
          { paidDay: day, reference: { in: bill.refs } },
        ],
      },
    });
    if (inUse) return;
    if (!claim) await verifyMergeOrders(db, receipts);
  }
  const duplicate = rows.some(
    (r) => r !== source && r.bill?.refs.some((ref) => bill.refs.includes(ref)),
  );
  if (duplicate) return;
  // A later payout against this receipt, or an existing unallocated recharge,
  // must be checked before creating another customer claim.
  const linkedReturn = await db.sqbStatementLine.findFirst({
    where: {
      day: { gte: day },
      cents: { lt: 0 },
      OR: bill.refs.map((ref) => ({ refs: { array_contains: [ref] } })),
    },
    select: { key: true },
  });
  if (linkedReturn)
    throw new ConflictException('此流水关联了退款，请先核实实际退回金额');
  if (
    rows.some(
      (r) =>
        r.status === 'systemOnly' &&
        r.receipt?.kind === 'RECHARGE' &&
        r.receipt.cents === cents,
    )
  )
    throw new ConflictException(
      '当天已有待核对的同额充值，请先核实是否已经入账',
    );

  const account =
    canCredit(u) && (!claim || held || claim === '会员充值')
      ? await resolveMember(db, gameId, linked[0], code)
      : {};
  const token = createHash('sha256')
    .update(
      JSON.stringify([
        day,
        caseId,
        version,
        selected,
        claim,
        gameId,
        cents,
        bill.key,
        bill.refs,
        bill.time,
        bill.cents,
        orders.map((o) => [o.id, o.updatedAt]),
        account,
      ]),
    )
    .digest('hex');
  return {
    token,
    claim,
    held,
    gameId,
    cents,
    orders: receipts,
    bill,
    canCredit: canCredit(u),
    ...account,
  };
}

export async function postBalance(
  tx: Db,
  service: MemberService,
  rows: Row[],
  u: Reviewer,
  input: BalanceRequest,
) {
  const { day, caseId, mode, version } = input;
  requireBalanceAccess(u, mode === 'credit');
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (
    !['credit', 'note', 'income'].includes(mode) ||
    input.confirmed !== true ||
    !note ||
    note.length > 100
  )
    throw new BadRequestException('请确认余额去向并填写核查依据');
  const plan = await balanceOptions(tx, rows, u, input);
  if (
    !plan ||
    plan.token !== input.token ||
    input.reference !== plan.bill.refs[0] ||
    (plan.held && mode !== 'credit') ||
    (mode === 'income' && plan.claim !== '其他收入') ||
    (plan.claim &&
      !plan.held &&
      mode !==
        { 会员充值: 'credit', 预存款: 'note', 其他收入: 'income' }[plan.claim])
  )
    return reject();
  const { orders, bill, cents, gameId, member } = plan;
  const operatorId = u.userId;
  const status =
    mode === 'credit'
      ? '转入会员余额'
      : mode === 'income'
        ? '其他收入'
        : plan.claim
          ? '预存款'
          : '客服余额留存';
  const summary = status + ' ¥' + (cents / 100).toFixed(2) + ' · ' + note;
  const balance: BalanceSummary = {
    ...(plan.claim ? { claim: plan.claim } : {}),
    gameId,
    cents,
    serials: orders.map((o) => o.serial),
  };
  if (mode === 'credit' && !member)
    throw new BadRequestException('请核实客户的会员账户');
  const receiptId = 'CREDIT:' + bill.key;
  if (!plan.held) {
    // Reserve every order and the payment before crediting a wallet.
    const members: Row[] = [
      ...orders.map((receipt) => ({ receipt, status: 'systemOnly' })),
      { bill, status: 'billOnly' },
      {
        status: 'systemOnly',
        receipt: {
          id: receiptId,
          cents,
          time: bill.time,
          serial: status,
          staff: '',
          refs: [],
        },
      },
    ];
    await tx.sqbReview.createMany({
      data: members.map((r) => ({
        day,
        operatorId,
        receiptId: r.receipt?.id || null,
        lineKey: r.bill?.key || null,
        reason: '组合核验 ' + summary,
      })),
    });
    await tx.sqbFollowUp.create({
      data: {
        caseId: 'bundle:balance:' + bill.key,
        day,
        operatorId,
        version: 1,
        action: 'bundle',
        note: summary,
        snapshot: JSON.parse(
          JSON.stringify({ kind: 'customerBalance', members }),
        ),
      },
    });
  }
  if (mode === 'credit') {
    const credited = await service.creditSqbBalanceTx(tx, {
      cents,
      operatorId,
      userId: member.userId,
      lineKey: bill.key,
      reference: bill.refs[0],
      receivedAt: new Date(bill.time.replace(' ', 'T') + '+08:00'),
      remark: (
        (plan.claim ? '收钱吧认领 ' : '收钱吧多付 ') +
        day +
        ' · ' +
        bill.refs[0] +
        ' · ' +
        balance.serials.join('、') +
        ' · ' +
        summary
      ).slice(0, 255),
    });
    balance.memberCode = member.memberCode;
    balance.rechargeNo = credited.rechargeNo;
    await tx.userLog.create({
      data: {
        userId: operatorId,
        action: 'SQB_BALANCE_CREDIT',
        targetType: 'USER',
        targetId: member.userId,
        remark: summary,
        newData: { ...balance, day, reference: bill.refs[0] },
      },
    });
  }
  await tx.sqbFollowUp.create({
    data: {
      caseId,
      version: version + 1,
      day,
      operatorId,
      action:
        mode === 'credit'
          ? 'balance_credit'
          : mode === 'income'
            ? 'other_income'
            : 'balance_note',
      reference: bill.refs[0],
      verifiedKey: plan.held ? null : bill.key,
      note: summary,
      snapshot: JSON.parse(
        JSON.stringify({ status: 'billOnly', bill, balance }),
      ),
    },
  });
  for (const id of new Set(orders.map((o) => o.orderId))) {
    await tx.userLog.create({
      data: {
        userId: operatorId,
        action: mode === 'credit' ? 'SQB_BALANCE_CREDIT' : 'SQB_BALANCE_NOTE',
        targetType: 'ORDER',
        targetId: id,
        remark: summary,
        newData: { ...balance, day, reference: bill.refs[0] },
      },
    });
  }
  return { success: true, cents, rechargeNo: balance.rechargeNo };
}

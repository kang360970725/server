import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Post,
  Req,
} from '@nestjs/common';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { receiptRange, shanghaiReceiptDay } from './receipt-reconciliation';
import { buildReport } from './operations-report';

const manage = 'finance:expense:manage',
  apply = 'finance:expense:apply';
type Actor = {
  user: {
    userId: number;
    permissions: string[];
    roleName: string;
    userType: string;
  };
};
type Input = Record<string, unknown>;
function field(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw new BadRequestException('请检查必填项和字段长度');
  return value.trim();
}
function date(value: unknown) {
  const day = field(value, 10);
  receiptRange({ startDate: day, endDate: day });
  if (day > shanghaiReceiptDay(new Date()))
    throw new BadRequestException('日期不能晚于今天');
  return day;
}
async function unique<T>(op: Promise<T>) {
  try {
    return await op;
  } catch (e) {
    if (e.code === 'P2002')
      throw new ConflictException('记录已更新或流水号重复，请刷新核对');
    throw e;
  }
}
@Controller('finance')
export class OperationsController {
  constructor(private db: PrismaService) {}
  @Post('operations')
  @Permissions('finance:dashboard:view')
  report(@Body() body: Input) {
    return buildReport(this.db, field(body.month, 7));
  }

  @Post('expenses/list')
  @Permissions(apply, manage)
  async list(@Req() { user }: Actor, @Body() b: Input) {
    const all =
      user.permissions.includes(manage) ||
      [user.roleName, user.userType].includes('SUPER_ADMIN');
    const month = field(b.month, 7);
    date(month + '-01');
    const q = b.q ? field(b.q, 100) : '';
    const where = {
      ...(!all ? { applicantId: user.userId } : {}),
      paidOn: { startsWith: month + '-' },
      status: b.voided === true ? 'VOID' : 'PAID',
      ...(b.category ? { category: field(b.category, 40) } : {}),
      ...(q
        ? {
            OR: [
              { purpose: { contains: q } },
              { payee: { contains: q } },
              { paymentRef: { contains: q } },
            ],
          }
        : {}),
    };
    const page = Number(b.page || 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000)
      throw new BadRequestException('页码无效');
    const [rows, stats] = await this.db.$transaction(
      [
        this.db.financeExpense.findMany({
          where,
          orderBy: [{ paidOn: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * 20,
          take: 20,
        }),
        this.db.financeExpense.aggregate({
          where,
          _sum: { amount: true },
          _count: true,
        }),
      ],
      { isolationLevel: 'RepeatableRead' },
    );
    return { rows, total: stats._count, sum: stats._sum.amount || 0 };
  }

  @Post('expenses/create')
  @Permissions(manage)
  async create(@Req() { user }: Actor, @Body() b: Input) {
    const day = date(b.paidOn);
    return unique(
      this.db.financeExpense.create({
        data: {
          applicantId: user.userId,
          payerId: user.userId,
          recordedAt: new Date(),
          status: 'PAID',
          amount: money(b.amount),
          paidOn: day,
          incurredOn: day,
          requestKey: field(b.requestKey, 64),
          purpose: field(b.purpose, 300),
          category: field(b.category, 40),
          payee: b.payee ? field(b.payee, 80) : '',
          voucher: '',
          paymentRef: b.paymentRef ? field(b.paymentRef, 100) : null,
        },
      }),
    );
  }

  @Post('expenses/void')
  @Permissions(manage)
  async voidEntry(@Req() { user }: Actor, @Body() b: Input) {
    const id = Number(b.id);
    if (!Number.isSafeInteger(id) || id < 1)
      throw new BadRequestException('记录无效');
    const original = await this.db.financeExpense.findUnique({ where: { id } });
    if (!original || original.status !== 'PAID')
      throw new ConflictException('记录已作废或不存在');
    const result = await this.db.financeExpense.updateMany({
      where: { id, status: 'PAID' },
      data: {
        status: 'VOID',
        // Preserve the original receipt on the voided row and free its unique reference for correction.
        ...(original.paymentRef && !original.voucher
          ? { paymentRef: null, voucher: original.paymentRef }
          : {}),
        reviewerId: user.userId,
        reviewedAt: new Date(),
        reason: field(b.reason, 200),
      },
    });
    if (!result.count) throw new ConflictException('记录已作废或不存在');
    return { success: true };
  }

  @Post('operations/daily')
  @Permissions(manage)
  async daily(@Req() { user }: Actor, @Body() b: Input) {
    const day = date(b.day);
    const previous = await this.db.financeDailyReceipt.findFirst({
      where: { day },
      orderBy: { version: 'desc' },
    });
    if (
      await this.db.sqbStatementLine.findFirst({
        where: { day },
        select: { key: true },
      })
    )
      throw new ConflictException('该日已有收钱吧流水，请在逐笔对账中核查');
    if (b.version !== (previous?.version ?? 0))
      throw new ConflictException('当天记录已变更，请刷新后重试');
    return unique(
      this.db.financeDailyReceipt.create({
        data: {
          day,
          version: (previous?.version ?? 0) + 1,
          gross: money(b.gross, true),
          refund: money(b.refund, true),
          note: b.note ? field(b.note, 200) : '',
          operatorId: user.userId,
        },
      }),
    );
  }
}
function money(input: unknown, allowZero = false) {
  if (typeof input !== 'number' && typeof input !== 'string')
    throw new BadRequestException('请输入金额');
  const value = String(input).trim();
  if (
    !/^\d{1,10}(\.\d{1,2})?$/.test(value) ||
    (!allowZero && Number(value) <= 0)
  )
    throw new BadRequestException('请检查金额，最多两位小数');
  return value;
}

import {
  Body,
  Controller,
  Post,
  Req,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { readStored } from './stored-value';
import { receiptRange, shanghaiReceiptDay } from './receipt-reconciliation';
import { OrdersService } from '../orders/orders.service';
import { requireReviewer, canCorrect, type Reviewer } from './sqb-duplicate';

const action = 'STORED_VALUE_CHECK';
function validate(user: Reviewer, day: string) {
  if (
    !user?.userId ||
    !(
      [user.roleName, user.userType].some(
        (v) => v?.trim().toUpperCase() === 'SUPER_ADMIN',
      ) ||
      [
        'wallet:transactions:page',
        'wallet:withdrawals:page',
        'finance:records:list',
      ].some((p) => user.permissions?.includes(p))
    )
  )
    throw new ForbiddenException('储值核对需要钱包流水查看权限');
  if (typeof day !== 'string' || !day || day > shanghaiReceiptDay(new Date()))
    throw new BadRequestException('日期无效');
  receiptRange({ startDate: day, endDate: day });
}
@Controller('finance/stored-value')
export class StoredValueController {
  constructor(
    private db: PrismaService,
    private orders?: OrdersService,
  ) {}
  @Post('list')
  @Permissions('finance:dashboard:view', 'finance:expense:manage')
  async list(@Req() req: { user: Reviewer }, @Body() { day }: { day: string }) {
    validate(req.user, day);
    return this.db.$transaction(
      async (tx) => {
        const report = await readStored(tx, day);
        const notes = await tx.userLog.findMany({
          where: {
            targetType: 'STORED_VALUE',
            action,
            targetId: { in: report.items.map((r) => r.id) },
          },
          select: {
            id: true,
            targetId: true,
            userId: true,
            remark: true,
            createdAt: true,
          },
          orderBy: { id: 'desc' },
        });
        return { ...report, notes, canRefund: canCorrect(req.user) };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
  @Post('refund')
  @Permissions('finance:expense:manage')
  async refund(
    @Req() req: { user: Reviewer },
    @Body()
    body: {
      day: string;
      id: number;
      keepId: number;
      token: string;
      confirmed: boolean;
      note: string;
    },
  ) {
    const { day, id, keepId, token, confirmed } = body;
    validate(req.user, day);
    requireReviewer(req.user);
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    if (
      ![id, keepId].every((n) => Number.isSafeInteger(n) && n > 0) ||
      id === keepId ||
      confirmed !== true ||
      !note ||
      note.length > 80 ||
      typeof token !== 'string' ||
      !token
    )
      throw new BadRequestException(
        '请选择退单和保留单，填写核查依据并确认退款',
      );
    try {
      return await this.db.$transaction(
        async (tx) => {
          for (const key of [id, keepId].sort((a, b) => a - b)) {
            await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${key} FOR UPDATE`;
          }
          const report = await readStored(tx, day);
          const group = report.groups.find((g) => g.token === token);
          const target = group?.orders.find((r) => r.id === id);
          const keep = group?.orders.find((r) => r.id === keepId);
          if (
            !target ||
            !keep ||
            target.seconds == null ||
            target.seconds < 0 ||
            target.seconds > 60 ||
            group.orders.indexOf(target) >= group.orders.indexOf(keep) ||
            [target, keep].some(
              (r) =>
                r.issues.length ||
                r.credit ||
                r.refunds ||
                r.net <= 0 ||
                r.service < 0 ||
                r.state !== '储值消费',
            )
          )
            throw new ConflictException(
              '重复派单线索已变化或存在异常，只能退前面的短单，请刷新核查',
            );
          return this.orders.refundStoredDuplicateTx(tx, {
            orderId: id,
            keepOrderId: keepId,
            day,
            operatorId: req.user.userId,
            note,
            cents: target.net,
            service: target.service,
          });
        },
        { isolationLevel: 'Serializable', timeout: 30000 },
      );
    } catch (e) {
      if (['P2002', 'P2034'].includes(e.code))
        throw new ConflictException('订单或钱包已变化，请刷新核实');
      throw e;
    }
  }
  @Post('follow')
  @Permissions('finance:expense:manage')
  async follow(
    @Req() req: { user: Reviewer },
    @Body() { day, id, note }: { day: string; id: number; note: string },
  ) {
    validate(req.user, day);
    if (
      !Number.isSafeInteger(id) ||
      typeof note !== 'string' ||
      !note.trim() ||
      note.trim().length > 200
    )
      throw new BadRequestException('请填写核查依据，最多200字');
    return this.db.$transaction(async (tx) => {
      const report = await readStored(tx, day);
      const row = report.items.find((r) => r.id === id);
      if (!row) throw new ConflictException('储值订单已变化，请刷新');
      await tx.userLog.create({
        data: {
          userId: req.user.userId,
          targetType: 'STORED_VALUE',
          targetId: id,
          action,
          remark: note.trim(),
          newData: { day, serial: row.serial },
        },
      });
      return { success: true };
    });
  }
}

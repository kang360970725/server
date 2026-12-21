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
import type { Reviewer } from './sqb-duplicate';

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
  constructor(private db: PrismaService) {}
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
        return { ...report, notes };
      },
      { isolationLevel: 'RepeatableRead' },
    );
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

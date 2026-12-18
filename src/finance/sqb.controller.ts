import {
  Controller,
  Post,
  Body,
  Req,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { FinanceService } from './finance.service';
import { Bill, parseBill } from './sqb-import';
import { matchBills, Receipt } from './sqb-match';
import { receiptRange, shanghaiReceiptDay } from './receipt-reconciliation';
import { createHash } from 'node:crypto';

type Actor = { user: { userId: number } };
const manage = 'finance:expense:manage',
  view = 'finance:dashboard:view';
function validateDay(day: string) {
  if (typeof day !== 'string' || !day || day > shanghaiReceiptDay(new Date()))
    throw new BadRequestException('日期无效');
  return receiptRange({ startDate: day, endDate: day });
}
function total(lines: { cents: number; fee: number | null }[]) {
  return lines.reduce(
    (a, r) => {
      if (r.cents > 0) a.gross += r.cents;
      else a.refund -= r.cents;
      a.fee += r.fee || 0;
      if (r.fee === null) a.unknown++;
      return a;
    },
    { gross: 0, refund: 0, fee: 0, unknown: 0 },
  );
}
@Controller('finance/sqb')
export class SqbController {
  constructor(
    private db: PrismaService,
    private finance: FinanceService,
  ) {}
  @Post('import')
  @Permissions(manage)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    }),
  )
  async upload(
    @Req() req: Actor,
    @UploadedFile() file: { buffer: Buffer },
    @Body() body: { confirm?: string; syncDay?: string },
  ) {
    if (!file?.buffer) throw new BadRequestException('请选择账单');
    const { lines, skipped, duplicates, verified, settlement } = parseBill(
      file.buffer,
    );
    const days = [...new Set(lines.map((b) => b.day))].sort();
    if (days.length > 31) throw new BadRequestException('单次最多导入 31 天');
    if (
      body.syncDay &&
      (!verified ||
        days.length !== 1 ||
        days[0] !== body.syncDay ||
        days[0] >= shanghaiReceiptDay(new Date()) ||
        duplicates)
    )
      throw new BadRequestException('自动同步仅接受已校验的完整历史单日流水');
    const existing = await this.db.sqbStatementLine.findMany({
      where: { key: { in: lines.map((l) => l.key) } },
    });
    const byKey = new Map(existing.map((l) => [l.key, l]));
    const fresh = lines.filter((l) => {
      const old = byKey.get(l.key);
      if (
        old &&
        (old.cents !== l.cents ||
          old.day !== l.day ||
          old.time !== l.time ||
          old.fee !== l.fee ||
          JSON.stringify(old.refs) !== JSON.stringify(l.refs))
      )
        throw new ConflictException(
          '已导入的流水 ' + l.refs[0] + ' 与文件内容冲突，请核查原始账单',
        );
      return !old;
    });
    const token = createHash('sha256')
      .update(file.buffer)
      .update(JSON.stringify(fresh.map((r) => r.key)))
      .digest('hex');
    const summary = {
      token,
      days,
      skipped,
      duplicates: duplicates + existing.length,
      count: fresh.length,
      ...total(fresh),
      verified,
      settlement,
      sample: fresh.slice(0, 3),
    };
    if (!body.confirm) {
      if (days.length !== 1 || !fresh.length) return summary;
      const receipts = await this.receipts(days[0]);
      const local = receipts.filter((r) => r.time.startsWith(days[0]));
      const rows = matchBills(days[0], lines, receipts, []);
      return {
        ...summary,
        trial: {
          systemCount: local.length,
          systemNet: local.reduce((a, r) => a + r.cents, 0),
          difference:
            lines.reduce((a, l) => a + l.cents, 0) -
            local.reduce((a, r) => a + r.cents, 0),
          matched: rows.filter((r) => r.status === 'matched').length,
          candidates: rows.filter((r) => r.status === 'candidate').length,
          ambiguous: rows.filter(
            (r) => r.candidateCount > 1 || r.candidates?.some((c) => c.shared),
          ).length,
          billOnly: rows.filter((r) => r.status === 'billOnly').length,
          amount: rows.filter((r) => r.status === 'amount').length,
          systemOnly: rows.filter((r) => r.status === 'systemOnly').length,
        },
      };
    }
    if (body.confirm !== token || !fresh.length)
      throw new ConflictException('预览已过期或没有可导入的交易，请重新预览');
    const operatorId = req.user.userId;
    try {
      await this.db.$transaction(
        async (tx) => {
          if (
            body.syncDay &&
            ((await tx.financeDailyReceipt.findFirst({
              where: { day: body.syncDay },
            })) ||
              (await tx.sqbStatementLine.findFirst({
                where: { day: body.syncDay },
              })))
          )
            throw new ConflictException('已有日账或流水，请人工核对后再补录');
          await tx.sqbStatementLine.createMany({
            data: fresh.map((l) => ({ ...l, operatorId })),
          });
          for (const day of new Set(fresh.map((r) => r.day))) {
            const all = await tx.sqbStatementLine.findMany({
              where: { day },
              select: { cents: true, fee: true },
            });
            const sums = total(all);
            const prev = await tx.financeDailyReceipt.findFirst({
              where: { day },
              orderBy: { version: 'desc' },
            });
            await tx.financeDailyReceipt.create({
              data: {
                day,
                version: (prev?.version || 0) + 1,
                operatorId,
                gross: sums.gross / 100,
                refund: sums.refund / 100,
                note: '收钱吧明细汇总 · ' + all.length + ' 笔',
              },
            });
          }
        },
        { timeout: 20000 },
      );
    } catch (e) {
      if (['P2002', 'P2034'].includes(e.code))
        throw new ConflictException('账单已有更新，请重新预览');
      throw e;
    }
    return summary;
  }

  @Post('list')
  @Permissions(view, manage)
  async list(@Body() { day }: { day: string }) {
    validateDay(day);
    const [lines, decisions, receipts] = await Promise.all([
      this.db.sqbStatementLine.findMany({
        where: { day },
        orderBy: { time: 'desc' },
      }),
      this.db.sqbReview.findMany({ where: { day } }),
      this.receipts(day),
    ]);
    return {
      day,
      ...total(lines),
      count: lines.length,
      rows: matchBills(day, lines as unknown as Bill[], receipts, decisions),
    };
  }

  private async receipts(day: string): Promise<Receipt[]> {
    const range = validateDay(day);
    const source = await this.finance.dashboardReconciliation({
      startDate: shanghaiReceiptDay(new Date(+range.startAt - 86400000)),
      endDate: shanghaiReceiptDay(range.endAt),
    });
    return source.data.rows
      .flatMap((d) => d.detailRows)
      .filter(
        (r) =>
          [
            'SHOUQIANBA_WAP',
            'MANUAL_CONFIRMED',
            'MANUAL_SHOUQIANBA',
            'MANUAL',
          ].includes(r.channel) &&
          !(
            r.channel === 'MANUAL_SHOUQIANBA' &&
            r.kind === 'INITIAL' &&
            [
              'TUTU_PLATFORM',
              'THIRD_PARTY_TRANSFER',
              'OFFICIAL_ACCOUNT',
            ].includes(r.orderSource) &&
            !r.paymentNo
          ),
      )
      .map((r) => ({
        id: r.receiptId,
        serial: r.autoSerial,
        staff: r.dispatcherLabel,
        time: new Date(Date.parse(r.paymentTime) + 28800000)
          .toISOString()
          .slice(0, 19)
          .replace('T', ' '),
        cents: Math.round(r.paidAmount * 100),
        refs: (r.kind === 'REFUND'
          ? [r.refundNo, r.externalRefundId]
          : r.kind === 'SUPPLEMENT'
            ? []
            : [
                r.clientSn,
                r.paymentNo,
                r.transactionId,
                r.providerSn,
                r.autoSerial,
              ]
        ).filter(Boolean),
      }));
  }

  @Post('review')
  @Permissions(manage)
  async review(
    @Req() req: Actor,
    @Body()
    body: {
      day: string;
      lineKey?: string;
      receiptId?: string;
      reason: string;
      undo?: number;
    },
  ) {
    const { day, lineKey, receiptId, undo } = body;
    validateDay(day);
    if (Number.isSafeInteger(undo) && undo > 0)
      return this.db.sqbReview.deleteMany({ where: { day, id: undo } });
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason || reason.length > 200 || (!lineKey && !receiptId))
      throw new BadRequestException('请选择记录并填写处理原因');
    const { rows } = await this.list({ day });
    const bill =
      lineKey &&
      rows.find(
        (r) => r.bill?.key === lineKey && !r.decision && r.status !== 'matched',
      );
    const system =
      receiptId &&
      rows.find(
        (r) =>
          r.receipt?.id === receiptId && !r.decision && r.status !== 'matched',
      );
    if (
      (lineKey && !bill) ||
      (receiptId && !system) ||
      (bill?.receipt && bill !== system) ||
      (system?.bill && bill !== system) ||
      (bill &&
        system &&
        Math.sign(bill.bill.cents) !== Math.sign(system.receipt.cents))
    )
      throw new ConflictException('流水已变更或收支方向不符，请刷新');
    try {
      return await this.db.sqbReview.create({
        data: {
          day,
          lineKey: lineKey || null,
          receiptId: receiptId || null,
          reason,
          operatorId: req.user.userId,
        },
      });
    } catch (e) {
      if (e.code === 'P2002')
        throw new ConflictException('该笔已经处理，请刷新');
      throw e;
    }
  }
}

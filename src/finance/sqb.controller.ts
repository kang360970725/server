import { dailyCheck, dailyMessage } from './sqb-daily';
import {
  monthDays,
  missingRanges,
  readMonthFile,
  monthTrial,
} from './sqb-month';
import { splitSeed } from './sqb-split';
import { RefundScope } from './sqb-returns';
import {
  poolSummary,
  previewGroup,
  postGroup,
  type GroupInput,
  checkPoolSource,
  poolBook,
  applyPool,
  poolPlan,
  postPool,
  undoPool,
  type PoolInput,
  type UndoPool,
} from './sqb-pool';
import { hourlyAudit } from './hourly-refund';
import { buildChecklist, checklistSelect } from './sqb-checklist';
import { isStored, storedFields } from './payment-source';
import { MemberService } from '../member/member.service';
import {
  balanceOptions,
  postBalance,
  requireBalanceAccess,
  type BalanceCase,
  type BalanceRequest,
} from './sqb-balance';
import { OrdersService } from '../orders/orders.service';
import type { Prisma } from '@prisma/client';
import {
  canCorrect,
  correctPair,
  duplicatePair,
  requireReviewer,
  type Reviewer,
  type Case,
  type Correction,
} from './sqb-duplicate';
import { exchangeSources, verifyExchangeSource } from './sqb-exchange-source';
import { sameCustomer, hasReversal, type Exchange } from './sqb-exchange';
import { analyse } from './sqb-analysis';
import { manualCombine, reviewIds, verifyMergeOrders } from './sqb-combine';
import type { SqbFollowUp } from '@prisma/client';
import {
  delta,
  crossDayLinks,
  identity,
  openRows,
  proof,
  reviewedRows,
  type Row,
  type Evidence,
} from './sqb-follow';
import { reconcileSaved, previousUnpaid } from './sqb-reconcile';
import { firstDispatches } from './sqb-offset';
import { contextOrders, explainTrial } from './sqb-trial';
import { Cron, Interval, Timeout } from '@nestjs/schedule';
import { Logger } from '@nestjs/common';
import {
  dailyCatchupDays,
  firstDailyStatement,
  syncMode,
  syncCron,
  syncSchedule,
  getStatement,
  dueSlot,
  syncHint,
  StatementTransportError,
} from './sqb-worker';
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

type Actor = { user: Reviewer };
const manage = 'finance:expense:manage',
  view = 'finance:dashboard:view';
// Only the analytical projection uses residual amounts, never mutate statement faces.
function analysisRow(r: Row): Row {
  if (r.status !== 'changed' || (!r.poolUsed && !r.refundEffect)) return r;
  const used = r.poolUsed || 0;
  return {
    ...r,
    poolUsed: undefined,
    refundEffect: undefined,
    status:
      r.refundEffect > 0 && !r.poolStale && !r.decision ? 'billOnly' : r.status,
    candidates: r.refundEffect ? undefined : r.candidates,
    bill: r.bill && {
      ...r.bill,
      cents: r.bill.cents - used - (r.refundEffect || 0),
    },
    receipt: r.receipt && { ...r.receipt, cents: r.receipt.cents - used },
  };
}
function validateDay(day: string) {
  if (typeof day !== 'string' || !day || day > shanghaiReceiptDay(new Date()))
    throw new BadRequestException('日期无效');
  return receiptRange({ startDate: day, endDate: day });
}
const savedMessage = '该日已有日账或流水，无需重复抓取，请查看已有记录';
class AlreadySaved extends ConflictException {}
function outsideSyncWindow(day: string) {
  const age = Date.now() - validateDay(day).startAt.getTime();
  if (age < 39 * 3600000) return '交易日次日北京时间 15:00 起可抓取';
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
    private orders?: OrdersService,
    private members?: MemberService,
  ) {}
  private syncing = false;

  // Only cache validated workbooks. Never reuse the computed order totals or
  // an operator's confirmation token when another request arrives.
  private readonly previews = new Map<
    string,
    { buffer: Buffer; expiresAt: number; timer: NodeJS.Timeout }
  >();

  private async savedDay(day: string, count?: number) {
    if (count) return true;
    if (
      await this.db.financeDailyReceipt.findFirst({
        where: { day },
        select: { day: true },
      })
    )
      return true;
    return (
      count === undefined &&
      !!(await this.db.sqbStatementLine.findFirst({
        where: { day },
        select: { key: true },
      }))
    );
  }

  private lastSlot = '';
  private retry?: { slot: string; after: number };
  private lastAttempt?: { at: string; day: string; message: string };

  // A suspended or newly deployed instance may miss the exact cron minute.
  // Do not start another download on every heartbeat or enable writes in preview.
  @Timeout(20000)
  async onSyncStartup() {
    await this.catchUpSync();
  }

  @Interval(5 * 60000)
  async catchUpSync() {
    if (syncMode() !== 'import' || !syncSchedule().from) return;
    const slot = dueSlot(new Date());
    if (
      this.lastSlot !== slot.key ||
      (this.retry?.slot === slot.key && this.retry.after <= Date.now())
    )
      await this.scheduledSync();
  }

  @Cron(syncCron, { timeZone: 'Asia/Shanghai' })
  async scheduledSync() {
    const now = new Date();
    const { from: first } = syncSchedule();
    const slot = dueSlot(now);
    const retrying = this.lastSlot === slot.key;
    if (
      !first ||
      this.syncing ||
      (retrying && (this.retry?.slot !== slot.key || this.retry.after > +now))
    )
      return;
    this.retry = undefined;
    this.lastSlot = slot.key;
    let issue = false;
    const report = (day: string, message: string, failed = false) => {
      if (!issue)
        this.lastAttempt = { at: new Date().toISOString(), day, message };
      if (failed) issue = true;
      if (failed) Logger.warn(day + ' ' + message, 'SQB');
      else Logger.log(day + ' ' + message, 'SQB');
    };
    // Do not expand the production auto-write horizon when enabling historical previews.
    for (
      let offset = slot.offset;
      offset < slot.offset + dailyCatchupDays();
      offset++
    ) {
      const day = shanghaiReceiptDay(new Date(+now - offset * 86400000));
      if (day < first) break;
      try {
        const result = await this.collect(day, 0);
        if (offset === slot.offset || result.added)
          report(
            day,
            result.mode === 'preview'
              ? '试算完成，未保存'
              : !result.added
                ? '同日流水已存在，已跳过重复保存，请查看分项校验'
                : '已保存 ' +
                  result.added +
                  ' 笔流水' +
                  (result.check ? ' · ' + dailyMessage(result.check) : ''),
          );
      } catch (error) {
        if (error instanceof AlreadySaved) {
          if (offset === slot.offset) report(day, '已有日账或流水，已跳过');
          continue;
        }
        if (error instanceof StatementTransportError) {
          // An independent replica may have completed the job meanwhile.
          const saved = await this.savedDay(day).catch(() => false);
          if (saved) {
            report(day, '已发现日账或流水，跳过重复采集，请查看分项校验');
            continue;
          }
          const retry = !retrying && error.retryable && syncMode() === 'import';
          if (retry)
            this.retry = { slot: slot.key, after: Date.now() + 5 * 60000 };
          report(
            day,
            error.message + (retry ? '，5 分钟后巡检重试一次' : ''),
            true,
          );
          break;
        }
        const status = error?.getStatus?.();
        if (status === 409 && (await this.savedDay(day).catch(() => false))) {
          report(
            day,
            '同日已有日账或流水，未覆盖。请查看分项校验并核实是否存在冲突',
            true,
          );
          continue;
        }
        report(
          day,
          status === 502
            ? '上游服务响应异常，请查主服务和采集器日志'
            : status === 400
              ? '账单校验失败，请核对日期、门店及导出完整性'
              : status === 409
                ? '已有冲突，请核查当日明细'
                : '同步未完成，请检查 server-main 的 SQB 日志',
          true,
        );
        if (status !== 409 && status !== 400) break;
      }
    }
  }

  // Cache validated, read-only ranges independently from day confirmations.
  private readonly historyFiles = new Map<
    string,
    { lines: Bill[]; expires: number; timer: NodeJS.Timeout }
  >();

  @Post('month-preview')
  @Permissions(manage)
  async monthPreview(@Body() body: { month: string }) {
    if (!body || Object.keys(body).some((k) => k !== 'month'))
      throw new BadRequestException('历史试算仅接受月份，不可提交入账参数');
    const days = monthDays(body.month);
    if (this.syncing) throw new ConflictException('采集任务进行中，请稍后再试');
    this.syncing = true;
    try {
      const store = process.env.SQB_STORE_NO?.trim();
      const savedLines = await this.db.sqbStatementLine.findMany({
        where: { day: { in: days } },
        select: {
          key: true,
          day: true,
          time: true,
          cents: true,
          fee: true,
          refs: true,
        },
        orderBy: [{ time: 'desc' }, { key: 'asc' }],
      });
      const saved = new Set(savedLines.map((l) => l.day));
      const lines: Bill[] = savedLines.map((l) => ({
        ...l,
        refs: l.refs as string[],
      }));
      const ranges = missingRanges(days, saved);
      let fetched = 0;
      for (const dates of ranges) {
        if (syncMode() === 'off')
          throw new BadRequestException('采集未启用，无法补查缺失日期');
        const range =
          dates.length === 1
            ? dates[0]
            : dates[0] + '..' + dates[dates.length - 1];
        const key = JSON.stringify([process.env.SQB_WORKER_URL, store, range]);
        const cached = this.historyFiles.get(key);
        if (cached && cached.expires > Date.now()) {
          lines.push(...cached.lines);
          continue;
        }
        if (cached) clearTimeout(cached.timer);
        const checked = readMonthFile(await getStatement(range), dates, store);
        const ttl = 15 * 60000;
        if (this.historyFiles.size >= 16) {
          const oldest = this.historyFiles.keys().next().value;
          clearTimeout(this.historyFiles.get(oldest).timer);
          this.historyFiles.delete(oldest);
        }
        const timer = setTimeout(() => this.historyFiles.delete(key), ttl);
        timer.unref?.();
        this.historyFiles.set(key, {
          lines: checked,
          expires: Date.now() + ttl,
          timer,
        });
        lines.push(...checked);
        fetched++;
      }
      const receipts = await this.receiptPeriod(days[0], days[days.length - 1]);
      const ids = [
        ...new Set(receipts.flatMap((r) => (r.orderId ? [r.orderId] : []))),
      ];
      const meta = ids.length
        ? await this.db.order.findMany({
            where: { id: { in: ids } },
            select: checklistSelect,
          })
        : [];
      return {
        ...monthTrial(days, lines, receipts, meta, saved),
        month: body.month,
        fetched,
      };
    } finally {
      this.syncing = false;
    }
  }

  @Post('sync')
  @Permissions(manage)
  async sync(
    @Req() req: Actor,
    @Body() body: { day: string; mode: string; confirmation?: string },
  ) {
    if (body.mode === 'confirmPreview') {
      if (
        syncMode() !== 'preview' ||
        typeof body.confirmation !== 'string' ||
        !/^[a-f0-9]{64}$/.test(body.confirmation)
      )
        throw new ConflictException('请重新抓取试算后确认保存');
      return this.collect(body.day, req.user.userId, body.confirmation);
    }
    if (body.mode !== syncMode())
      throw new ConflictException('同步配置已变化，请刷新');
    return this.collect(body.day, req.user.userId);
  }

  private async collect(
    day: string,
    operatorId: number,
    confirmation?: string,
  ) {
    const mode = syncMode();
    if (mode === 'off') throw new BadRequestException('采集未启用');
    const outside = outsideSyncWindow(day);
    if (outside) throw new BadRequestException(outside);
    if (this.syncing) throw new ConflictException('正在同步，请稍后再试');
    this.syncing = true;
    try {
      if (await this.savedDay(day)) throw new AlreadySaved(savedMessage);
      const key = JSON.stringify([
        process.env.SQB_WORKER_URL,
        process.env.SQB_STORE_NO,
        day,
      ]);
      const cached = this.previews.get(key);
      const reuse = mode === 'preview' && cached?.expiresAt > Date.now();
      const file = { buffer: reuse ? cached.buffer : await getStatement(day) };
      if (!operatorId)
        Logger.log(day + ' FILE_RECEIVED ' + file.buffer.length, 'SQB');
      const actor = { user: { userId: operatorId } };
      const preview = await this.parseUpload(
        actor,
        file,
        { syncDay: day },
        true,
      );
      if (!operatorId)
        Logger.log(
          day + ' FILE_VALIDATED ' + (preview.count + preview.duplicates),
          'SQB',
        );
      if (
        preview.duplicates &&
        (preview.count ||
          (await this.db.sqbStatementLine.count({ where: { day } })) !==
            preview.duplicates)
      )
        throw new ConflictException('部分流水重复或不完整，请人工核对');
      if (
        confirmation &&
        preview.count &&
        confirmation !== preview.confirmation
      )
        throw new ConflictException('流水或系统记录已变化，请重新试算后保存');
      const saved =
        (mode === 'import' || !!confirmation) && preview.count
          ? await this.parseUpload(
              actor,
              file,
              {
                syncDay: day,
                confirm: preview.token,
              },
              true,
            )
          : undefined;
      const added = saved?.count ?? 0;
      if (added && cached) {
        clearTimeout(cached.timer);
        this.previews.delete(key);
      }
      if (mode === 'preview' && !confirmation && preview.count && !reuse) {
        if (cached) clearTimeout(cached.timer);
        const ttl = 15 * 60_000;
        const timer = setTimeout(() => this.previews.delete(key), ttl);
        timer.unref();
        this.previews.set(key, {
          buffer: file.buffer,
          expiresAt: Date.now() + ttl,
          timer,
        });
      }
      const details =
        mode === 'preview' &&
        !confirmation &&
        operatorId > 0 &&
        preview.count &&
        'trial' in preview &&
        preview.trial
          ? explainTrial(
              preview.trial.rows,
              await contextOrders(this.db, day),
              await firstDispatches(this.db, preview.trial.rows),
            )
          : undefined;
      return {
        day,
        mode,
        details,
        confirmation: details ? preview.confirmation : undefined,
        previous:
          details && 'trial' in preview && preview.trial
            ? await previousUnpaid(
                this.db,
                day,
                preview.trial.difference,
                preview.trial.rows,
                details.offsets,
              )
            : undefined,
        added,
        check: saved?.check,
        count: preview.count + preview.duplicates,
        net: preview.count ? preview.gross - preview.refund : null,
        trial:
          'trial' in preview && preview.trial
            ? { ...preview.trial, rows: undefined }
            : undefined,
      };
    } finally {
      this.syncing = false;
    }
  }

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
    @Body() body: { confirm?: string; syncDay?: string; historyDay?: string },
  ) {
    if (body.historyDay !== undefined) {
      validateDay(body.historyDay);
      if (
        body.syncDay !== undefined ||
        body.historyDay >= shanghaiReceiptDay(new Date())
      )
        throw new BadRequestException('请指定唯一的历史交易日');
      if (!process.env.SQB_STORE_NO?.trim())
        throw new BadRequestException('历史补录需要先配置门店号');
      if (await this.savedDay(body.historyDay))
        throw new ConflictException(
          '已有日账或流水，不能重复补录，请核对历史明细',
        );
      return this.parseUpload(
        req,
        file,
        { syncDay: body.historyDay, confirm: body.confirm },
        false,
        true,
      );
    }
    return this.parseUpload(req, file, body, false);
  }

  private async parseUpload(
    req: Actor,
    file: { buffer: Buffer },
    body: { confirm?: string; syncDay?: string },
    internal: boolean,
    historical = false,
  ) {
    if (!file?.buffer) throw new BadRequestException('请选择账单');
    const {
      lines,
      skipped,
      duplicates,
      verified,
      settlement,
      stores,
      missingStore,
    } = parseBill(file.buffer);
    if (
      body.syncDay &&
      process.env.SQB_STORE_NO &&
      (missingStore ||
        stores.length !== 1 ||
        stores[0] !== process.env.SQB_STORE_NO.trim())
    )
      throw new BadRequestException('流水门店与配置不一致');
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
      throw new BadRequestException(
        historical
          ? '请上传 ' + body.syncDay + ' 当日完整流水，需含原表汇总且无重复'
          : '自动同步仅接受已校验的完整历史单日流水',
      );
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
      .update(
        historical
          ? 'history:' + body.syncDay + ':' + req.user.userId + ':'
          : '',
      )
      .update(file.buffer)
      .update(JSON.stringify(fresh.map((r) => r.key)))
      .digest('hex');
    // The automatic boundary also applies to neighbouring-day receipt hints.
    const readReceipts = (day: string) =>
      internal && req.user.userId === 0 && day === syncSchedule().from
        ? this.receiptPeriod(day, shanghaiReceiptDay(validateDay(day).endAt))
        : this.receipts(day);
    const summary = {
      check: undefined as ReturnType<typeof dailyCheck> | undefined,
      confirmation: undefined as string | undefined,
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
      const receipts = await readReceipts(days[0]);
      const local = receipts.filter((r) => r.time.startsWith(days[0]));
      const rows = matchBills(days[0], lines, receipts, []);
      // Cloud exports may regenerate workbook metadata. Compare the actual ledger entries.
      if (internal)
        summary.confirmation = createHash('sha256')
          .update(
            JSON.stringify([
              req.user.userId,
              days[0],
              stores,
              lines.map((l) => [l.key, l.cents, l.time, l.fee, l.refs]).sort(),
              local
                .map((r) => [
                  r.id,
                  r.cents,
                  r.time,
                  r.refundStatus,
                  r.pendingPartial,
                ])
                .sort(),
            ]),
          )
          .digest('hex');
      return {
        ...summary,
        trial: {
          rows: internal ? rows : undefined,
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
    const inputs = new Map<string, Receipt[]>();
    for (const day of new Set(fresh.map((l) => l.day)))
      inputs.set(day, await readReceipts(day));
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
              orderBy: { time: 'desc' },
            });
            const sums = total(all);
            const decisions = await tx.sqbReview.findMany({ where: { day } });
            const rows = await reconcileSaved(
              tx,
              matchBills(
                day,
                all as unknown as Bill[],
                inputs.get(day)!,
                decisions,
              ),
            );
            const prev = await tx.financeDailyReceipt.findFirst({
              where: { day },
              orderBy: { version: 'desc' },
            });
            if (internal && day >= firstDailyStatement) {
              summary.check = dailyCheck(
                { ...sums, count: all.length },
                rows,
                verified && all.length === fresh.length,
              );
            }
            await tx.sqbFollowUp.create({
              data: {
                caseId: 'day:' + day,
                day,
                version: (prev?.version || 0) + 1,
                action: internal ? 'sync' : 'upload',
                operatorId,
                note: historical ? '换单核查 · 历史账单补录' : '',
                snapshot: JSON.parse(
                  JSON.stringify({
                    check: summary.check,
                    rows: openRows(rows),
                    keys: internal
                      ? fresh.filter((l) => l.day === day).map((l) => l.key)
                      : [],
                  }),
                ),
              },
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
        {
          timeout: 20000,
          ...(historical ? { isolationLevel: 'Serializable' as const } : {}),
        },
      );
    } catch (e) {
      if (['P2002', 'P2034'].includes(e.code))
        throw new ConflictException('账单已有更新，请重新预览');
      throw e;
    }
    return summary;
  }

  @Post('hourly-audit')
  @Permissions(view, manage)
  async audit(@Body() body: { before?: number }) {
    return this.db.$transaction((tx) => hourlyAudit(tx, body?.before), {
      isolationLevel: 'RepeatableRead',
    });
  }

  @Post('list')
  @Permissions(view, manage)
  async list(@Body() { day }: { day: string }) {
    const raw = await this.rawList(day);
    const syncBlockedReason = (await this.savedDay(day, raw.count))
      ? savedMessage
      : outsideSyncWindow(day);
    const data = {
      ...raw,
      syncBlocked: !!syncBlockedReason,
      syncBlockedReason,
      syncSchedule: syncSchedule(),
      dailyCatchupDays: dailyCatchupDays(),
      syncHint: syncHint(),
      syncAttempt: this.lastAttempt,
    };
    if (!data.count) return data;
    const [rows, locks] = await Promise.all([
      reconcileSaved(this.db, data.rows),
      this.mergeLocks(day, data.rows),
    ]);
    const displayRows = rows.map(
      (row): Row =>
        locks.has(identity(day, row)) ? { ...row, mergeLocked: true } : row,
    );
    const pool = poolSummary(rows);
    let syncSource: { automatic: boolean; at: Date } | undefined;
    let check: ReturnType<typeof dailyCheck> | undefined;
    if (day >= firstDailyStatement) {
      const [record, events] = await Promise.all([
        this.db.financeDailyReceipt.findFirst({
          where: { day },
          orderBy: { version: 'desc' },
          select: { gross: true, refund: true, version: true },
        }),
        this.db.sqbFollowUp.findMany({
          where: { day, caseId: 'day:' + day, action: 'sync' },
          orderBy: { version: 'desc' },
          take: 1,
          select: {
            snapshot: true,
            version: true,
            operatorId: true,
            createdAt: true,
          },
        }),
      ]);
      const keys = (events[0]?.snapshot as { keys?: string[] } | undefined)
        ?.keys;
      const bills = new Set(rows.flatMap((r) => (r.bill ? [r.bill.key] : [])));
      const verified =
        !!record &&
        record.version === events[0]?.version &&
        Math.round(Number(record.gross) * 100) === data.gross &&
        Math.round(Number(record.refund) * 100) === data.refund &&
        Array.isArray(keys) &&
        keys.length === data.count &&
        bills.size === data.count &&
        new Set(keys).size === data.count &&
        keys.every((k) => bills.has(k));
      if (verified && events[0].createdAt) {
        syncSource = {
          automatic: events[0].operatorId === 0,
          at: events[0].createdAt,
        };
      }
      check = dailyCheck(data, displayRows, verified, pool);
    }
    const difference =
      data.gross -
      data.refund -
      rows.reduce((sum, r) => sum + (r.receipt?.cents || 0), 0);
    return {
      ...data,
      rows: displayRows,
      syncSource,
      difference,
      pool,
      check,
      duplicateAdjustment: data.rows.reduce(
        (sum, r) => sum + (r.duplicateAdjustment || 0),
        0,
      ),
      exchangeAdjustment: data.rows.reduce(
        (sum, r) => sum + (r.exchangeAdjustment || 0),
        0,
      ),
      remainingDifference: openRows(rows).reduce((sum, r) => sum + delta(r), 0),
      previous: await previousUnpaid(this.db, day, difference, rows),
      context: openRows(rows).length ? await contextOrders(this.db, day) : [],
    };
  }

  // Match only the requested trading day. Never recursively expand bundles or
  // add an older cash payment to the replacement day's receipts.
  private async exchangeDay(
    day: string,
    transaction?: Prisma.TransactionClient,
    scope = this.refundScope(transaction),
  ) {
    const db = transaction ?? this.db;
    const [lines, reviews, receipts] = await Promise.all([
      db.sqbStatementLine.findMany({
        where: { day },
        orderBy: { time: 'desc' },
      }),
      db.sqbReview.findMany({ where: { day } }),
      scope.receiptsFor(day),
    ]);
    if (!lines.length) return [];
    const rows = matchBills(day, lines as unknown as Bill[], receipts, reviews);
    return reconcileSaved(db, await scope.project(rows));
  }

  private refundScope(tx?: Prisma.TransactionClient) {
    return new RefundScope(tx ?? this.db, (d) => this.receipts(d, tx));
  }
  private async rawList(
    day: string,
    transaction?: Prisma.TransactionClient,
    scope = this.refundScope(transaction),
  ) {
    validateDay(day);
    const db = transaction ?? this.db;
    const [lines, decisions, receipts] = await Promise.all([
      db.sqbStatementLine.findMany({
        where: { day },
        orderBy: { time: 'desc' },
      }),
      db.sqbReview.findMany({ where: { day } }),
      scope.receiptsFor(day),
    ]);
    const verified = decisions.length
      ? await db.sqbFollowUp.findMany({
          where: {
            action: { in: ['verified', 'bundle'] },
            OR: [{ day }, { paidDay: day }],
          },
        })
      : [];
    const correctionIds = verified.flatMap((e) => {
      const info = e.snapshot as { kind?: string; refundNo?: string };
      return e.action === 'bundle' &&
        info.kind === 'duplicateVoid' &&
        info.refundNo
        ? [info.refundNo]
        : [];
    });
    const corrections = correctionIds.length
      ? await db.orderRefund.findMany({
          where: {
            refundNo: { in: correctionIds },
            status: 'SUCCESS',
            channel: 'SQB_DUPLICATE_VOID',
            externalRefundId: null,
          },
          select: {
            refundNo: true,
            orderId: true,
            amount: true,
            raw: true,
            refundType: true,
            order: { select: { status: true } },
          },
        })
      : [];
    const exchanges = verified.flatMap((event) => {
      if (event.action !== 'bundle') return [];
      const snapshot = event.snapshot as unknown as {
        exchange?: Exchange;
        members: Row[];
      };
      return snapshot.exchange
        ? [
            {
              day: event.day,
              paymentDay: snapshot.exchange.payment.day,
              priorRefundDay: snapshot.exchange.priorRefundDay,
              refundId: snapshot.exchange.refund.id,
              targetId: snapshot.members[0]?.receipt?.orderId,
            },
          ]
        : [];
    });
    const sources: Awaited<ReturnType<typeof exchangeSources>> = [];
    const linked: Row[] = [];
    for (const d of new Set(exchanges.map((x) => x.day))) {
      const ids = new Set(
        exchanges.filter((x) => x.day === d).map((x) => x.refundId),
      );
      sources.push(
        ...(await exchangeSources(db, d, [...ids])).filter((s) =>
          ids.has(s.refund.id),
        ),
      );
    }
    for (const d of new Set(
      exchanges.flatMap((x) => [x.day, x.paymentDay, x.priorRefundDay]),
    )) {
      if (d && d !== day)
        linked.push(...(await this.exchangeDay(d, transaction, scope)));
    }
    if (exchanges.length) {
      const targets = await db.order.findMany({
        where: { id: { in: exchanges.map((x) => x.targetId).filter(Boolean) } },
        select: {
          id: true,
          customerGameId: true,
          customerOriginalIdentifier: true,
          customerUserId: true,
          status: true,
          refunds: {
            where: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } },
            select: { id: true },
          },
        },
      });
      for (const { refundId, targetId } of exchanges) {
        const source = sources.find((s) => s.refund.id === refundId);
        const target = targets.find((t) => t.id === targetId);
        if (
          source &&
          (!target ||
            !sameCustomer(source, target) ||
            target.refunds.length ||
            ['CANCELLED', 'REFUNDED'].includes(target.status))
        )
          source.block = '新单或客户身份已变化';
      }
    }
    return {
      day,
      syncMode: syncMode(),
      ...total(lines),
      count: lines.length,
      rows: await applyPool(
        db,
        day,
        reviewedRows(
          matchBills(day, lines as unknown as Bill[], receipts, decisions),
          verified,
          sources,
          corrections,
          linked,
        ),
        scope,
      ),
    };
  }

  private async receipts(
    day: string,
    transaction?: Prisma.TransactionClient,
  ): Promise<Receipt[]> {
    const range = validateDay(day);
    return this.receiptPeriod(
      shanghaiReceiptDay(new Date(+range.startAt - 86400000)),
      shanghaiReceiptDay(range.endAt),
      transaction,
    );
  }

  private async receiptPeriod(
    startDate: string,
    endDate: string,
    transaction?: Prisma.TransactionClient,
  ): Promise<Receipt[]> {
    const source = await this.finance.dashboardReconciliation(
      { startDate, endDate },
      transaction,
    );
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
        kind: r.kind,
        channelLabel: r.channelLabel,
        orderStatus: r.orderStatus,
        refundStatus: r.refundStatus,
        pendingPartial: r.kind === 'INITIAL' ? r.pendingPartial : undefined,
        orderId: r.orderId,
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

  private async checked(
    day: string,
    transaction?: Prisma.TransactionClient,
    scope = this.refundScope(transaction),
  ): Promise<Row[]> {
    const data = await this.rawList(day, transaction, scope);
    return data.count ? reconcileSaved(transaction ?? this.db, data.rows) : [];
  }

  private async mergeLocks(day: string, rows: Row[]) {
    const events = await this.db.sqbFollowUp.findMany({
      where: { OR: [{ day }, { paidDay: day }], action: 'reported' },
      select: { caseId: true, reference: true, paidDay: true },
    });
    const locked = new Set(events.map((e) => e.caseId));
    const references = new Set(
      events.filter((e) => e.paidDay === day).map((e) => e.reference),
    );
    for (const row of rows)
      if (row.bill?.refs.some((ref) => references.has(ref)))
        locked.add(identity(day, { bill: row.bill, status: 'billOnly' }));
    return locked;
  }

  @Post('analysis')
  @Permissions(view, manage)
  async analysis(@Body() { day }: { day: string }) {
    const range = validateDay(day);
    const scope = this.refundScope();
    const saved = await this.checked(day, undefined, scope);
    const rows = saved.map(analysisRow);
    if (!rows.length) throw new ConflictException('请先保存该日账单');
    const ids = [
      ...new Set(rows.map((r) => r.receipt?.orderId).filter(Boolean)),
    ];
    const [meta, days, locked, sources] = await Promise.all([
      this.db.order.findMany({
        where: { id: { in: ids } },
        select: checklistSelect,
      }),
      this.db.sqbStatementLine.groupBy({
        by: ['day'],
        where: {
          day: {
            not: day,
            gte: shanghaiReceiptDay(new Date(+range.startAt - 7 * 86400000)),
            lte: shanghaiReceiptDay(new Date(+range.startAt + 7 * 86400000)),
          },
        },
        orderBy: { day: 'desc' },
      }),
      this.mergeLocks(day, rows),
      exchangeSources(this.db, day),
    ]);
    const adjacent: Row[] = [];
    const byDay = new Map<string, Row[]>();
    for (const d of days) {
      const other = (await this.checked(d.day, undefined, scope)).map(
        analysisRow,
      );
      byDay.set(d.day, other);
      adjacent.push(...other);
    }
    const possible = meta.filter((m) =>
      rows.some(
        (r) =>
          r.receipt?.orderId === m.id &&
          r.receipt.kind === 'INITIAL' &&
          ['systemOnly', 'amount'].includes(r.status),
      ),
    );
    const leads = sources.filter((s) =>
      possible.some((m) => sameCustomer(s, m)),
    );
    const history: Row[] = [];
    for (const d of new Set(
      leads.flatMap((s) => [s.paymentDay, s.refund.time.slice(0, 10)]),
    )) {
      if (!d || d >= day) continue;
      const prior =
        byDay.get(d) ?? (await this.exchangeDay(d, undefined, scope));
      history.push(...prior);
      for (const id of await this.mergeLocks(d, prior)) locked.add(id);
    }
    const result = analyse(
      day,
      rows,
      meta,
      adjacent,
      locked,
      await firstDispatches(this.db, rows),
      leads,
      history,
    );
    // A manually saved total can exist even when there are no statement lines.
    const missing = result.cards.filter((c) => c.exchange?.missingStatement);
    if (missing.length) {
      const days = [...new Set(missing.map((c) => c.exchange.historyDay))];
      const saved = new Set(
        (
          await this.db.financeDailyReceipt.findMany({
            where: { day: { in: days } },
            select: { day: true },
            distinct: ['day'],
          })
        ).map((r) => r.day),
      );
      for (const card of missing) {
        if (!saved.has(card.exchange.historyDay)) continue;
        card.exchange.missingStatement = false;
        card.next = card.exchange.block =
          '该日已有日账，暂缺收钱吧明细。请先核实原日账，避免重复入账。';
      }
    }
    const netBills = new Map(
      [...rows, ...adjacent]
        .filter((r) => r.refundTrace)
        .map((r) => [r.bill.key, r.refundTrace]),
    );
    for (const card of result.cards) {
      const traces = [...card.bills, ...card.relatedBills]
        .map((b) => netBills.get(b.key))
        .filter(Boolean);
      if (!traces.length) continue;
      const blocked = traces.find((t) => t.block);
      card.reason +=
        ' ' +
        traces
          .map(
            (t) =>
              t.block ||
              '原收 ¥' +
                (t.payment.cents / 100).toFixed(2) +
                '，已退 ¥' +
                (t.returned / 100).toFixed(2) +
                '，净收 ¥' +
                (t.net / 100).toFixed(2) +
                '。',
          )
          .join(' ');
      if (card.bills.some((b) => netBills.has(b.key))) {
        card.confirmable = false;
        card.next = blocked
          ? '请先核对原流水、退款凭证和系统退款记录。'
          : '含部分退款，请核实付款人后按剩余净额在资金池试算。';
      }
    }
    const tasks = buildChecklist(
      day,
      rows,
      meta,
      result,
      days.map((d) => d.day),
      locked,
    );
    const steps = tasks.length
      ? await this.db.sqbFollowUp.findMany({
          where: { day, action: { in: ['investigate', 'reported'] } },
          orderBy: { version: 'desc' },
          select: {
            caseId: true,
            version: true,
            operatorId: true,
            action: true,
            note: true,
          },
        })
      : [];
    return {
      ...result,
      cards: result.cards.map((card) => ({
        ...card,
        ...(card.kind === 'split' && !card.difference
          ? {
              split: splitSeed(
                day,
                rows,
                [
                  ...card.orders.map((r) => r.id),
                  ...card.bills.map((b) => b.key),
                ],
                locked,
              ),
            }
          : {}),
      })),
      checklist: tasks.map(({ bundle, ...task }) => ({
        ...task,
        split:
          bundle ??
          (!task.difference
            ? splitSeed(
                day,
                rows,
                task.cases.map((c) => c.key),
                locked,
              )
            : undefined),
        cases: task.cases.map((c) => ({
          ...c,
          latest: steps.find((s) => s.caseId === c.caseId),
        })),
      })),
    };
  }

  @Post('confirm-group')
  @Permissions(manage)
  async confirmGroup(
    @Req() req: Actor,
    @Body()
    body: {
      day: string;
      id?: string;
      originalSerial?: string;
      originalReference?: string;
      transferConfirmed?: boolean;
      receiptIds?: string[];
      lineKey?: string;
      references: string[];
      note: string;
    },
  ) {
    const { day, receiptIds, lineKey, references } = body;
    const manual = receiptIds !== undefined || lineKey !== undefined;
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    if (
      !note ||
      note.length > 160 ||
      !Array.isArray(references) ||
      !references.every((r) => typeof r === 'string' && !!r.trim()) ||
      (manual ? body.id !== undefined : typeof body.id !== 'string')
    )
      throw new BadRequestException('请填写核查依据及每笔收钱吧流水号');
    const suggested = manual
      ? undefined
      : (await this.analysis({ day })).cards.find((c) => c.id === body.id);
    const exchange = suggested?.exchange;
    const card = manual
      ? manualCombine(day, await this.checked(day), receiptIds, lineKey)
      : suggested;
    if (
      !card?.confirmable ||
      card.difference !==
        (exchange && !exchange.included ? exchange.refund.cents : 0)
    )
      throw new ConflictException('组合已变化、存在差额或已被占用，请重新分析');
    if (
      exchange &&
      (body.transferConfirmed !== true ||
        typeof body.originalSerial !== 'string' ||
        body.originalSerial.trim() !== exchange.refund.serial ||
        typeof body.originalReference !== 'string' ||
        body.originalReference.trim() !== exchange.payment?.refs[0] ||
        !exchange.original ||
        exchange.block ||
        card.orders.length !== 1 ||
        card.bills.length > 1 ||
        card.orders[0].cents + exchange.refund.cents !==
          (card.bills[0]?.cents ?? 0))
    )
      throw new ConflictException(
        '请核实原单号、原付款流水及未退回客户的抵用凭证',
      );
    const { id } = card;
    const refs = references.map((s) => s.trim());
    if (
      new Set(refs).size !== card.bills.length ||
      refs.length !== card.bills.length ||
      !card.bills.every((b) => refs.includes(b.refs[0]))
    )
      throw new ConflictException('请逐笔核实收钱吧主流水号');
    const operatorId = req.user.userId;
    const members: Row[] = [
      ...card.orders.map((receipt) => ({ receipt, status: 'systemOnly' })),
      ...card.bills.map((bill) => ({ bill, status: 'billOnly' })),
    ];
    if (exchange) {
      if (exchange.included || exchange.priorRefundDay)
        members.push({ status: 'systemOnly', receipt: exchange.refund });
      if (!exchange.alreadyReviewed)
        members.push({
          status: 'matched',
          receipt: exchange.original,
          bill: exchange.payment,
        });
    }
    const memberDay = (r: Row) =>
      exchange ? r.bill?.day || r.receipt.time.slice(0, 10) : day;
    const reason =
      '组合核验 ' +
      id.slice(0, 10) +
      (exchange ? ' · 换单抵用' : '') +
      ' · ' +
      note;
    try {
      await this.db.$transaction(
        async (tx) => {
          if (exchange) {
            await checkPoolSource(tx, exchange.refund.orderId);
            const source = await verifyExchangeSource(tx, day, exchange.refund);
            const live = new Map<string, Row[]>();
            for (const d of new Set([
              day,
              exchange.payment.day,
              exchange.refund.time.slice(0, 10),
            ])) {
              live.set(d, await this.exchangeDay(d, tx));
            }
            const original = live
              .get(exchange.payment.day)
              .find((r) => r.receipt?.id === exchange.original.id);
            const newOrder = live
              .get(day)
              .find((r) => r.receipt?.id === card.orders[0].id);
            const supplement =
              !!card.bills.length &&
              live.get(day).find((r) => r.bill?.key === card.bills[0].key);
            const refund = live
              .get(exchange.refund.time.slice(0, 10))
              .find((r) => r.receipt?.id === exchange.refund.id);
            if (
              !original ||
              original.refundTrace ||
              original.bill?.key !== exchange.payment.key ||
              original.bill.refs[0] !== exchange.payment.refs[0] ||
              original.bill.cents !== exchange.payment.cents ||
              !['offset', 'ambiguous', 'matched', 'reviewed'].includes(
                original.status,
              ) ||
              !!original.decision !== exchange.alreadyReviewed ||
              !newOrder ||
              newOrder.decision ||
              !(
                newOrder.status === 'systemOnly' ||
                (newOrder === supplement && newOrder.status === 'amount')
              ) ||
              (card.bills.length &&
                (!supplement ||
                  supplement.refundTrace ||
                  supplement.bill.refs[0] !== card.bills[0].refs[0] ||
                  supplement.bill.cents !== card.bills[0].cents ||
                  supplement.decision ||
                  !(
                    supplement.status === 'billOnly' ||
                    (supplement.status === 'amount' &&
                      supplement.receipt?.id === card.orders[0].id)
                  ))) ||
              !!refund !== !!(exchange.priorRefundDay || exchange.included) ||
              (refund &&
                (refund.status !== 'systemOnly' ||
                  refund.decision ||
                  refund.receipt.cents !== exchange.refund.cents))
            )
              throw new ConflictException(
                '原单、补差或退款流水已变化，请重新核对',
              );
            const order = await tx.order.findUnique({
              where: { id: card.orders[0].orderId },
              select: {
                customerGameId: true,
                customerUserId: true,
                customerOriginalIdentifier: true,
                status: true,
                refunds: {
                  where: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } },
                  select: { id: true },
                },
              },
            });
            if (
              !order ||
              hasReversal(source, exchange.payment, card.bills[0]) ||
              !sameCustomer(source, order) ||
              order.refunds.length ||
              ['REFUNDED', 'CANCELLED'].includes(order.status)
            )
              throw new ConflictException('新订单或客户信息已变化，请重新核查');
            if (
              exchange.alreadyReviewed &&
              !(await tx.sqbReview.findFirst({
                where: {
                  day: exchange.payment.day,
                  receiptId: { in: reviewIds(exchange.original) },
                  lineKey: exchange.payment.key,
                },
              }))
            )
              throw new ConflictException('原付款核验已变更');
            await verifyMergeOrders(
              tx,
              exchange.alreadyReviewed
                ? card.orders
                : [...card.orders, exchange.original],
            );
          } else if (card.orders.length > 1)
            await verifyMergeOrders(tx, card.orders);
          const claims = await tx.sqbFollowUp.findMany({
            select: { caseId: true },
            where: {
              action: 'reported',
              OR: [
                {
                  caseId: { in: members.map((m) => identity(memberDay(m), m)) },
                },
                {
                  paidDay: { in: [...new Set(members.map(memberDay))] },
                  reference: {
                    in: members.flatMap((r) => r.bill?.refs || []),
                  },
                },
              ],
            },
          });
          if (claims.length)
            throw new ConflictException('已进入补收核验，请刷新');
          await tx.sqbReview.createMany({
            data: members.map((r) => ({
              day: memberDay(r),
              receiptId: r.receipt?.id || null,
              lineKey: r.bill?.key || null,
              reason,
              operatorId,
            })),
          });
          await tx.sqbFollowUp.create({
            data: {
              day,
              paidDay: exchange?.priorRefundDay,
              // Reserve the source uniquely without inventing a cash refund.
              // A later real payout needs its own review on its actual posting day.
              caseId: exchange
                ? 'bundle:exchange:' + exchange.refund.id
                : 'bundle:' + id,
              version: 1,
              operatorId,
              action: 'bundle',
              note,
              snapshot: JSON.parse(
                JSON.stringify({
                  members,
                  kind: card.kind,
                  exchange,
                  analysisId: exchange ? id : undefined,
                  transferConfirmed: exchange ? true : undefined,
                }),
              ),
            },
          });
        },
        {
          isolationLevel: 'Serializable',
          ...(exchange ? { timeout: 30000 } : {}),
        },
      );
    } catch (e) {
      if (['P2002', 'P2034'].includes(e.code))
        throw new ConflictException('流水或订单已被其他人处理，请刷新');
      throw e;
    }
    return { success: true };
  }

  private poolRead(tx?: Prisma.TransactionClient) {
    const scope = this.refundScope(tx);
    return (day: string) => this.checked(day, tx, scope);
  }
  @Post('pool-group-preview')
  @Permissions(view, manage)
  async groupPreview(@Body() body: GroupInput) {
    validateDay(body.day);
    validateDay(body.sourceDay);
    return previewGroup(this.db, this.poolRead(), body);
  }
  @Post('pool')
  @Permissions(view, manage)
  async pool(@Body() body: Pick<PoolInput, 'day' | 'sourceDay'>) {
    validateDay(body.day);
    validateDay(body.sourceDay);
    return (await poolBook(this.db, this.poolRead(), body.day, body.sourceDay))
      .data;
  }
  @Post('pool-preview')
  @Permissions(view, manage)
  async previewPool(@Body() body: PoolInput) {
    validateDay(body.day);
    validateDay(body.sourceDay);
    return (await poolPlan(this.db, this.poolRead(), body)).preview;
  }
  private async poolWrite<T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    try {
      return await this.db.$transaction(work, {
        isolationLevel: 'Serializable',
        timeout: 30000,
      });
    } catch (e) {
      if (['P2002', 'P2034'].includes(e.code))
        throw new ConflictException('该笔资金已被处理，请刷新后核对');
      throw e;
    }
  }
  @Post('pool-group-confirm')
  @Permissions(manage)
  async confirmPoolGroup(@Req() req: Actor, @Body() body: GroupInput) {
    requireBalanceAccess(req.user, false);
    validateDay(body.day);
    validateDay(body.sourceDay);
    return this.poolWrite((tx) =>
      postGroup(tx, this.poolRead(tx), body, req.user.userId),
    );
  }
  @Post('pool-confirm')
  @Permissions(manage)
  async confirmPool(@Req() req: Actor, @Body() body: PoolInput) {
    requireBalanceAccess(req.user, false);
    validateDay(body.day);
    validateDay(body.sourceDay);
    return this.poolWrite((tx) =>
      postPool(tx, this.poolRead(tx), body, req.user.userId),
    );
  }
  @Post('pool-undo')
  @Permissions(manage)
  async reversePool(@Req() req: Actor, @Body() body: UndoPool) {
    requireBalanceAccess(req.user, false);
    validateDay(body.day);
    return this.poolWrite((tx) => undoPool(tx, body, req.user.userId));
  }

  @Post('balance-options')
  @Permissions(manage)
  async balancePreview(@Req() req: Actor, @Body() body: BalanceCase) {
    validateDay(body.day);
    requireBalanceAccess(req.user, !!body.memberCode);
    const rows = await this.checked(body.day);
    try {
      return (await balanceOptions(this.db, rows, req.user, body)) || {};
    } catch (error) {
      if (error instanceof ConflictException) return { warning: error.message };
      throw error;
    }
  }

  @Post('balance')
  @Permissions(manage)
  async settleBalance(@Req() req: Actor, @Body() body: BalanceRequest) {
    validateDay(body.day);
    requireBalanceAccess(req.user, body.mode === 'credit');
    try {
      return await this.db.$transaction(
        async (tx) => {
          const rows = await this.checked(body.day, tx);
          return postBalance(tx, this.members, rows, req.user, body);
        },
        { isolationLevel: 'Serializable', timeout: 30000 },
      );
    } catch (e) {
      if (['P2002', 'P2034'].includes(e.code))
        throw new ConflictException('该笔多付款已处理或记录有变化，请刷新');
      throw e;
    }
  }

  @Post('duplicate-options')
  @Permissions(manage)
  async duplicateOptions(@Req() req: Actor, @Body() body: Case) {
    requireReviewer(req.user);
    validateDay(body.day);
    try {
      const pair = await duplicatePair(
        this.db,
        await this.checked(body.day),
        body,
      );
      return pair
        ? {
            token: pair.token,
            options: pair.options,
            bill: pair.bill,
            warning: pair.warning,
          }
        : body.peerId
          ? { block: '找不到符合条件的同客户同额订单，请刷新排查分析。' }
          : {};
    } catch (error) {
      if (error instanceof ConflictException) return { block: error.message };
      throw error;
    }
  }

  @Post('void-duplicate')
  @Permissions(manage)
  async voidDuplicate(@Req() req: Actor, @Body() body: Correction) {
    requireReviewer(req.user);
    validateDay(body.day);
    try {
      return await this.db.$transaction(
        async (tx) => {
          const rows = await this.checked(body.day, tx);
          return correctPair(tx, this.orders, req.user, body, rows);
        },
        { isolationLevel: 'Serializable', timeout: 30000 },
      );
    } catch (e) {
      if (['P2002', 'P2034'].includes(e.code))
        throw new ConflictException('订单或流水已被其他人处理，请刷新');
      throw e;
    }
  }

  @Post('backlog')
  @Permissions(view, manage)
  async backlog(@Body() body: { day: string }, @Req() req?: Actor) {
    validateDay(body.day);
    const [days, reviews, events] = await Promise.all([
      this.db.sqbStatementLine.groupBy({
        by: ['day'],
        orderBy: { day: 'asc' },
      }),
      this.db.sqbReview.groupBy({ by: ['day'] }),
      this.db.sqbFollowUp.findMany({ orderBy: { version: 'asc' } }),
    ]);
    const snapshots = new Map<string, Row[]>(),
      cloud = new Map<string, Evidence>();
    const history = new Map<string, SqbFollowUp[]>();
    const scope = this.refundScope();
    const recalc = new Set([body.day, ...reviews.map((r) => r.day)]);
    for (const t of (await scope.index()).values()) {
      recalc.add(t.payment.day);
      for (const f of t.refunds) recalc.add(f.day);
    }
    for (const e of events) {
      if (['bundle', 'pool_apply', 'pool_undo'].includes(e.action)) continue;
      if (e.action === 'sync' || e.action === 'upload') {
        const snapshot = e.snapshot as unknown as {
          rows: Row[];
          keys: string[];
        };
        snapshots.set(e.day, snapshot.rows);
        if (e.action === 'sync')
          cloud.set(e.day, { day: e.day, keys: snapshot.keys });
      } else {
        const group = history.get(e.caseId) || [];
        group.push(e);
        history.set(e.caseId, group);
        recalc.add(e.day);
        if (e.paidDay) recalc.add(e.paidDay);
      }
    }
    const byDay = new Map<string, Row[]>();
    for (const { day } of days) {
      const snapshot = snapshots.get(day);
      byDay.set(
        day,
        snapshot && !recalc.has(day)
          ? snapshot
          : await this.checked(day, undefined, scope),
      );
    }
    const items = new Map<string, { day: string; row: Row; stale?: boolean }>();
    for (const [day, rows] of byDay) {
      for (const row of openRows(rows))
        items.set(identity(day, row), { day, row });
    }
    // Keep the original discrepancy visible if its order disappeared or only
    // a heuristic time pairing has since become available.
    for (const [day, pending] of snapshots) {
      if (!recalc.has(day)) continue;
      const live = byDay.get(day) || [];
      for (const row of pending) {
        const id = identity(day, row);
        if (items.has(id)) continue;
        const current = live.find((r) =>
          row.receipt ? identity(day, r) === id : r.bill?.key === row.bill?.key,
        );
        if (!current || (current.status === 'offset' && delta(row) !== 0))
          items.set(id, { day, row, stale: true });
      }
    }
    for (const [id, steps] of history) {
      const last = steps[steps.length - 1];
      if (last.action === 'verified' || items.has(id)) continue;
      const prior = last.snapshot as unknown as Row;
      const current = byDay
        .get(last.day)
        ?.find((r) =>
          prior.receipt
            ? identity(last.day, r) === id
            : r.bill?.key === prior.bill?.key,
        );
      if (
        last.action === 'reported' ||
        (current?.status !== 'reviewed' &&
          current?.status !== 'matched' &&
          current?.status !== 'grouped' &&
          current?.status !== 'recovered')
      )
        items.set(id, {
          day: last.day,
          row: last.snapshot as unknown as Row,
          stale: true,
        });
    }
    // Older imported snapshots can predate the payment-source split.
    const historicIds = [
      ...new Set(
        [
          ...[...items.values()].map((i) => i.row.receipt?.orderId),
          ...[...history.values()].map(
            (steps) => (steps[0]?.snapshot as unknown as Row)?.receipt?.orderId,
          ),
        ].filter(Boolean),
      ),
    ];
    const historical = historicIds.length
      ? await this.db.order.findMany({
          where: { id: { in: historicIds } },
          select: {
            id: true,
            customerUserId: true,
            customerGameId: true,
            ...storedFields,
          },
        })
      : [];
    const stored = new Set(historical.filter(isStored).map((o) => o.id));
    for (const [key, item] of items)
      if (stored.has(item.row.receipt?.orderId)) items.delete(key);
    for (const [key, steps] of history)
      if (stored.has((steps[0]?.snapshot as unknown as Row)?.receipt?.orderId))
        history.delete(key);
    const links = crossDayLinks(items, historical);
    return {
      statementDays: days.map((d) => d.day),
      canCorrect: canCorrect(req?.user),
      archive: [...history].flatMap(([caseId, steps]) => {
        const last = steps[steps.length - 1];
        if (items.has(caseId)) return [];
        return [
          {
            caseId,
            day: last.day,
            row: last.snapshot as unknown as Row,
            closed: true,
            steps: steps.map(({ snapshot, ...step }) => step),
          },
        ];
      }),
      items: [...items].map(([caseId, { day, row, stale }]) => {
        const steps = history.get(caseId) || [],
          last = steps[steps.length - 1];
        let evidence: Bill | undefined, warning: string | undefined;
        if (stale) warning = '原记录有变化，请回到交易日核查';
        else if (last?.action === 'reported' && last.paidDay) {
          try {
            evidence = proof(
              last,
              row,
              byDay.get(last.paidDay) || [],
              cloud.get(last.paidDay),
            );
          } catch (e) {
            if (!(e instanceof ConflictException)) throw e;
            warning = e.message;
          }
        }
        return {
          caseId,
          day,
          row,
          stale,
          warning,
          links: links.get(caseId),
          evidence,
          steps: steps.map(({ snapshot, ...step }) => step),
        };
      }),
    };
  }

  @Post('follow')
  @Permissions(manage)
  async follow(
    @Req() req: Actor,
    @Body()
    body: {
      day: string;
      caseId: string;
      version: number;
      note: string;
      action: string;
      reference?: string;
      claim?: string;
      paidDay?: string;
      key?: string;
    },
  ) {
    const { day, caseId, version, action } = body,
      operatorId = req.user.userId;
    validateDay(day);
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    if (
      !note ||
      note.length > 200 ||
      !['investigate', 'reported', 'verified'].includes(action) ||
      typeof caseId !== 'string' ||
      !Number.isSafeInteger(version) ||
      version < 0
    )
      throw new BadRequestException('请选择处理方式并填写核查依据');
    const source = openRows(await this.checked(day)).find(
      (r) => identity(day, r) === caseId,
    );
    if (
      !source ||
      source.poolUsed ||
      source.poolStale ||
      (source.refundTrace &&
        (action !== 'investigate' || body.claim !== undefined))
    )
      throw new ConflictException('原记录已变化，请刷新');
    const last = await this.db.sqbFollowUp.findFirst({
      where: { caseId },
      orderBy: { version: 'desc' },
    });
    if ((last?.version || 0) !== version || last?.action === 'verified')
      throw new ConflictException('处理记录已更新，请刷新');
    let paidDay: string | null = null,
      reference: string | null = null,
      bill: Bill | undefined;
    if (last?.action === 'reported' && action === 'investigate')
      throw new ConflictException('补收待核验，请修正补收凭证或继续等待同步');
    if (body.claim !== undefined) {
      if (
        action !== 'investigate' ||
        !source.bill ||
        source.bill.cents <= 0 ||
        source.receipt ||
        source.decision ||
        ![
          '会员充值',
          '预存款',
          '历史欠款',
          '订单收款',
          '其他收入',
          '疑似误付',
        ].includes(body.claim)
      )
        throw new BadRequestException('请核实待认领流水和资金用途');
      reference = '认领待核 · ' + body.claim;
    }
    if (action === 'reported') {
      paidDay = body.paidDay || '';
      validateDay(paidDay);
      reference =
        typeof body.reference === 'string' ? body.reference.trim() : '';
      if (
        !source.receipt ||
        source.receipt.cents <= 0 ||
        source.decision ||
        !['systemOnly', 'amount'].includes(source.status) ||
        delta(source) >= 0 ||
        paidDay <= day ||
        !reference ||
        reference.length > 128
      )
        throw new BadRequestException(
          '请核实漏收记录，填写后续补收日期和完整流水号',
        );
    }
    if (action === 'verified') {
      if (!last?.paidDay || last.action !== 'reported')
        throw new ConflictException('请先登记补收');
      paidDay = last.paidDay;
      reference = last.reference;
      const sync = await this.db.sqbFollowUp.findFirst({
        where: { day: paidDay, action: 'sync' },
      });
      bill = proof(
        last,
        source,
        await this.checked(paidDay),
        sync
          ? { day: paidDay, keys: (sync.snapshot as unknown as Evidence).keys }
          : undefined,
      );
      if (bill.key !== body.key) throw new ConflictException('核验流水已变化');
    }
    try {
      await this.db.$transaction(async (tx) => {
        if (bill) {
          const reason = '补收核验 ' + day + ' → ' + paidDay + ' ' + reference;
          await tx.sqbReview.createMany({
            data: [
              {
                day,
                lineKey: source.bill?.key || null,
                receiptId: source.receipt!.id,
                reason,
                operatorId,
              },
              {
                day: paidDay!,
                lineKey: bill.key,
                receiptId: null,
                reason,
                operatorId,
              },
            ],
          });
        }
        await tx.sqbFollowUp.create({
          data: {
            caseId,
            day,
            version: version + 1,
            action,
            operatorId,
            note,
            paidDay,
            reference,
            verifiedKey: bill?.key,
            snapshot: JSON.parse(JSON.stringify(source)),
          },
        });
        // A bundle may have committed between the initial list read and the
        // report insert. Reject stale claims before committing the report.
        if (action === 'reported') {
          const lines = await tx.sqbStatementLine.findMany({
            where: { day: paidDay, refs: { array_contains: [reference] } },
            select: { key: true },
          });
          const taken = await tx.sqbReview.findFirst({
            where: {
              OR: [
                { receiptId: { in: reviewIds(source.receipt) } },
                { lineKey: { in: lines.map((line) => line.key) } },
              ],
            },
            select: { id: true },
          });
          if (taken) throw new ConflictException('订单或流水已核验，请刷新');
        }
      });
    } catch (e) {
      if (['P2002', 'P2034'].includes(e.code))
        throw new ConflictException('该流水已占用或记录已变化，请刷新');
      throw e;
    }
    return { success: true };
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
      reference?: string;
      undo?: number;
    },
  ) {
    const { day, lineKey, receiptId, undo } = body;
    validateDay(day);
    if (Number.isSafeInteger(undo) && undo > 0) {
      const data = await this.rawList(day);
      const row = data.rows.find((r) => r.decision?.id === undo);
      if (
        !row ||
        row.status === 'recovered' ||
        row.decision?.reason.startsWith('资金池') ||
        row.decision?.reason.startsWith('组合核验 ') ||
        row.decision?.reason.startsWith('补收核验 ')
      )
        throw new ConflictException('已核验的组合或补收不可单笔撤销');
      return this.poolWrite(async (tx) => {
        if (row.receipt?.orderId)
          await checkPoolSource(tx, row.receipt.orderId);
        return tx.sqbReview.deleteMany({ where: { day, id: undo } });
      });
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (
      !reason ||
      reason.length > 200 ||
      reason.startsWith('资金池') ||
      reason.startsWith('补收核验 ') ||
      reason.startsWith('组合核验 ') ||
      !lineKey ||
      !receiptId
    )
      throw new BadRequestException('请选择记录并填写处理原因');
    const { rows, count } = await this.rawList(day);
    if (!count) throw new ConflictException('请先同步收钱吧流水再核查');
    const bill =
      lineKey &&
      rows.find(
        (r) =>
          r.bill?.key === lineKey &&
          !r.decision &&
          !r.refundTrace &&
          r.status !== 'matched',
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
      (bill && system && bill.bill.cents !== system.receipt.cents)
    )
      throw new ConflictException(
        '仅可关联同额且未占用的真实流水和系统订单，请刷新',
      );
    if (
      typeof body.reference !== 'string' ||
      !bill.bill.refs.includes(body.reference.trim())
    )
      throw new ConflictException('请按付款凭证核实完整流水号');
    const pending = await this.db.sqbFollowUp.findFirst({
      where: { caseId: identity(day, system) },
      orderBy: { version: 'desc' },
    });
    if (pending?.action === 'reported' || pending?.action === 'verified')
      throw new ConflictException('该订单已登记补收，须在跨日待核查中核验');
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

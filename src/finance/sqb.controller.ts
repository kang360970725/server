import { analyse } from './sqb-analysis';
import type { SqbFollowUp } from '@prisma/client';
import {
  delta,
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
import { Cron } from '@nestjs/schedule';
import { Logger } from '@nestjs/common';
import { syncMode, getStatement } from './sqb-worker';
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
  private syncing = false;

  @Cron('0 15 15,18,22 * * *', { timeZone: 'Asia/Shanghai' })
  async scheduledSync() {
    const now = new Date();
    if (syncMode() === 'off' || this.syncing) return;
    const first = process.env.SQB_SYNC_FROM;
    if (!first || !/^\d{4}-\d{2}-\d{2}$/.test(first)) return;
    for (let offset = 1; offset <= 7; offset++) {
      const day = shanghaiReceiptDay(new Date(+now - offset * 86400000));
      if (day < first) break;
      try {
        if (await this.db.financeDailyReceipt.findFirst({ where: { day } }))
          continue;
        const result = await this.collect(day, 0);
        Logger.log(
          JSON.stringify({
            day,
            mode: result.mode,
            added: result.added,
            difference: result.trial?.difference,
          }),
          'SQB',
        );
      } catch (error) {
        Logger.warn(
          day + ' 同步未完成 ' + (error?.getStatus?.() || 'ERROR'),
          'SQB',
        );
        if (error?.getStatus?.() !== 409) break;
      }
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
    const age = Date.now() - validateDay(day).startAt.getTime();
    if (age < 39 * 3600000 || age > 8 * 86400000)
      throw new BadRequestException(
        '仅支持近七个已结束交易日，昨日账单请于北京时间15点后抓取',
      );
    if (this.syncing) throw new ConflictException('正在同步，请稍后再试');
    this.syncing = true;
    try {
      const file = { buffer: await getStatement(day) };
      const actor = { user: { userId: operatorId } };
      const preview = await this.parseUpload(
        actor,
        file,
        { syncDay: day },
        true,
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
      const added =
        (mode === 'import' || !!confirmation) && preview.count
          ? (
              await this.parseUpload(
                actor,
                file,
                {
                  syncDay: day,
                  confirm: preview.token,
                },
                true,
              )
            ).count
          : 0;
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
    @Body() body: { confirm?: string; syncDay?: string },
  ) {
    return this.parseUpload(req, file, body, false);
  }

  private async parseUpload(
    req: Actor,
    file: { buffer: Buffer },
    body: { confirm?: string; syncDay?: string },
    internal: boolean,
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
        stores[0] !== process.env.SQB_STORE_NO)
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
      const receipts = await this.receipts(days[0]);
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
              local.map((r) => [r.id, r.cents, r.time]).sort(),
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
      inputs.set(day, await this.receipts(day));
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
            await tx.sqbFollowUp.create({
              data: {
                caseId: 'day:' + day,
                day,
                version: (prev?.version || 0) + 1,
                action: internal ? 'sync' : 'upload',
                operatorId,
                note: '',
                snapshot: JSON.parse(
                  JSON.stringify({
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
    const data = await this.rawList(day);
    if (!data.count) return data;
    const rows = await reconcileSaved(this.db, data.rows);
    const difference =
      data.gross -
      data.refund -
      rows.reduce((sum, r) => sum + (r.receipt?.cents || 0), 0);
    return {
      ...data,
      rows,
      difference,
      previous: await previousUnpaid(this.db, day, difference, rows),
      context: openRows(rows).length ? await contextOrders(this.db, day) : [],
    };
  }

  private async rawList(day: string) {
    validateDay(day);
    const [lines, decisions, receipts] = await Promise.all([
      this.db.sqbStatementLine.findMany({
        where: { day },
        orderBy: { time: 'desc' },
      }),
      this.db.sqbReview.findMany({ where: { day } }),
      this.receipts(day),
    ]);
    const verified = decisions.length
      ? await this.db.sqbFollowUp.findMany({
          where: {
            action: { in: ['verified', 'bundle'] },
            OR: [{ day }, { paidDay: day }],
          },
        })
      : [];
    return {
      day,
      syncMode: syncMode(),
      ...total(lines),
      count: lines.length,
      rows: reviewedRows(
        matchBills(day, lines as unknown as Bill[], receipts, decisions),
        verified,
      ),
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
        kind: r.kind,
        channelLabel: r.channelLabel,
        orderStatus: r.orderStatus,
        refundStatus: r.refundStatus,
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

  private async checked(day: string) {
    const data = await this.rawList(day);
    return data.count ? reconcileSaved(this.db, data.rows) : [];
  }

  @Post('analysis')
  @Permissions(view, manage)
  async analysis(@Body() { day }: { day: string }) {
    const range = validateDay(day);
    const rows = await this.checked(day);
    if (!rows.length) throw new ConflictException('请先保存该日账单');
    const ids = [
      ...new Set(rows.map((r) => r.receipt?.orderId).filter(Boolean)),
    ];
    const [meta, days, events] = await Promise.all([
      this.db.order.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          customerGameId: true,
          openedAt: true,
          projectSnapshot: true,
        },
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
      this.db.sqbFollowUp.findMany({
        where: { OR: [{ day }, { paidDay: day }], action: 'reported' },
        select: { caseId: true, reference: true, paidDay: true },
      }),
    ]);
    const adjacent: Row[] = [];
    for (const d of days) adjacent.push(...(await this.checked(d.day)));
    const locked = new Set(events.map((e) => e.caseId));
    for (const r of rows)
      if (
        r.bill &&
        events.some(
          (e) => e.paidDay === day && r.bill.refs.includes(e.reference),
        )
      )
        locked.add(identity(day, r));
    return analyse(
      day,
      rows,
      meta,
      adjacent,
      locked,
      await firstDispatches(this.db, rows),
    );
  }

  @Post('confirm-group')
  @Permissions(manage)
  async confirmGroup(
    @Req() req: Actor,
    @Body()
    body: { day: string; id: string; references: string[]; note: string },
  ) {
    const { day, id, references } = body;
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    if (
      !note ||
      note.length > 160 ||
      !Array.isArray(references) ||
      !references.every((r) => typeof r === 'string' && !!r.trim()) ||
      typeof id !== 'string'
    )
      throw new BadRequestException('请填写核查依据及每笔收钱吧流水号');
    const result = await this.analysis({ day });
    const card = result.cards.find((c) => c.id === id);
    if (!card?.confirmable || card.difference !== 0)
      throw new ConflictException('组合已变化、存在差额或已被占用，请重新分析');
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
    const reason = '组合核验 ' + id.slice(0, 10) + ' · ' + note;
    try {
      await this.db.$transaction(
        async (tx) => {
          const claims = await tx.sqbFollowUp.findMany({
            where: {
              action: 'reported',
              OR: [
                { caseId: { in: members.map((m) => identity(day, m)) } },
                {
                  paidDay: day,
                  reference: { in: card.bills.flatMap((b) => b.refs) },
                },
              ],
            },
          });
          if (claims.length)
            throw new ConflictException('已进入补收核验，请刷新');
          await tx.sqbReview.createMany({
            data: members.map((r) => ({
              day,
              receiptId: r.receipt?.id || null,
              lineKey: r.bill?.key || null,
              reason,
              operatorId,
            })),
          });
          await tx.sqbFollowUp.create({
            data: {
              day,
              caseId: 'bundle:' + id,
              version: 1,
              operatorId,
              action: 'bundle',
              note,
              snapshot: JSON.parse(
                JSON.stringify({ members, kind: card.kind }),
              ),
            },
          });
        },
        { isolationLevel: 'Serializable' },
      );
    } catch (e) {
      if (['P2002', 'P2034'].includes(e.code))
        throw new ConflictException('流水或订单已被其他人处理，请刷新');
      throw e;
    }
    return { success: true };
  }

  @Post('backlog')
  @Permissions(view, manage)
  async backlog(@Body() body: { day: string }) {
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
    const recalc = new Set([body.day, ...reviews.map((r) => r.day)]);
    for (const e of events) {
      if (e.action === 'bundle') continue;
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
        snapshot && !recalc.has(day) ? snapshot : await this.checked(day),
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
    return {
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
    if (!source) throw new ConflictException('原记录已变化，请刷新');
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
      });
    } catch (e) {
      if (e.code === 'P2002')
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
        row.decision?.reason.startsWith('组合核验 ') ||
        row.decision?.reason.startsWith('补收核验 ')
      )
        throw new ConflictException('已核验的组合或补收不可单笔撤销');
      return this.db.sqbReview.deleteMany({ where: { day, id: undo } });
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (
      !reason ||
      reason.length > 200 ||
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

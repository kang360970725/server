import { isStored, storedFields } from './payment-source';
import type { Prisma } from '@prisma/client';
import { Injectable } from '@nestjs/common';
import { pendingPartial, ReceiptItem, receiptRange, reconcileReceipts } from './receipt-reconciliation';
import { PrismaService } from '../prisma/prisma.service';
import { FinanceDashboardSummaryDto } from './dto/finance-dashboard-summary.dto';
import { FinanceDashboardTrendDto } from './dto/finance-dashboard-trend.dto';
import { FinanceDashboardCostStructureDto } from './dto/finance-dashboard-cost-structure.dto';
import { FinanceRecordListDto } from './dto/finance-record-list.dto';

export function mergeFinanceCashFlowSummary(base: any, receipt: any, refundAmount: any, refundCount: any) {
    const round2 = (value: any) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
    const paidAmountTotal = round2(receipt?.allPaidAmountTotal);
    const refundAmountTotal = round2(refundAmount);
    const netRevenueAmountTotal = round2(paidAmountTotal - refundAmountTotal);
    const grossProfitAmountTotal = round2(netRevenueAmountTotal - Number(base?.fulfillmentCostTotal || 0));
    return {
        ...base,
        orderCount: Number(receipt?.allOrderCount || 0),
        paidAmountTotal,
        orderPaidAmountTotal: round2(receipt?.orderPaidAmountTotal),
        rechargeAmountTotal: round2(receipt?.rechargeAmountTotal),
        rechargeCount: Number(receipt?.rechargeCount || 0),
        refundAmountTotal,
        refundCount: Number(refundCount || 0),
        netRevenueAmountTotal,
        grossProfitAmountTotal,
        grossProfitRate: netRevenueAmountTotal > 0 ? round2((grossProfitAmountTotal / netRevenueAmountTotal) * 100) : 0,
        cashFlowSummaryApplied: true,
    };
}

@Injectable()
export class FinanceService {
    constructor(private readonly prisma: PrismaService) {}

    private round2(val: any) {
        const n = Number(val ?? 0);
        if (!Number.isFinite(n)) return 0;
        return Math.round(n * 100) / 100;
    }

    private toDateStr(date: Date | string) {
        const d = new Date(date);
        const y = d.getFullYear();
        const m = `${d.getMonth() + 1}`.padStart(2, '0');
        const day = `${d.getDate()}`.padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    private buildPaymentRange(params: { startDate?: string; endDate?: string; date?: string }) {
        if (params.date) {
            return {
                startAt: new Date(`${params.date}T00:00:00.000+08:00`),
                endAt: new Date(`${params.date}T23:59:59.999+08:00`),
            };
        }

        const now = new Date();
        const startAt = params.startDate
            ? new Date(`${params.startDate}T00:00:00.000+08:00`)
            : new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const endAt = params.endDate
            ? new Date(`${params.endDate}T23:59:59.999+08:00`)
            : new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

        return { startAt, endAt };
    }

    private getOrderSourceLabel(orderSource?: string | null) {
        const code = String(orderSource || '').trim() || 'CUSTOMER_SERVICE_MANUAL';
        const labelMap: Record<string, string> = {
            TUTU_PLATFORM: '突突平台',
            THIRD_PARTY_TRANSFER: '第三方转单',
            MINIAPP_SELF_SERVICE: '小程序自助下单',
            CUSTOMER_SERVICE_MANUAL: '客服手动派单',
            STORE_PENDING_SETTLEMENT: '门店订单-待结算',
            LIVE_LUCKY_BAG_GIFT: '直播间福袋赠送',
            OFFICIAL_ACCOUNT: '公众号下单',
        };
        return labelMap[code] || code;
    }

    private getUserTypeLabel(userType?: string | null) {
        const code = String(userType || '').trim().toUpperCase();
        const labelMap: Record<string, string> = {
            SUPER_ADMIN: '超级管理员',
            ADMIN: '管理管理员',
            STAFF: '员工',
            CUSTOMER_SERVICE: '客服',
            OPERATION: '运营',
            FINANCE: '财务',
            REGISTERED_USER: '普通用户',
        };
        return labelMap[code] || code || '未知';
    }

    private getDispatcherLabel(dispatcher?: { name?: string | null; userType?: string | null } | null) {
        const name = String(dispatcher?.name || '').trim() || '未指定';
        const userTypeLabel = this.getUserTypeLabel(dispatcher?.userType || null);
        return `${name}(${userTypeLabel})`;
    }

    private getCashAmount(order: any) {
        if (order?.isGifted) return 0;
        return this.round2(Number(order?.paidAmount ?? 0));
    }

    private isManualReceiptSource(orderSource?: string | null) {
        const source = String(orderSource || '').trim() || 'CUSTOMER_SERVICE_MANUAL';
        return source !== 'MINIAPP_SELF_SERVICE';
    }

    private buildWhere(params: {
        startDate?: string;
        endDate?: string;
        billingMode?: string;
        orderType?: string;
        projectId?: number;
        bizLine?: string;
        customerUserId?: number;
        isComplained?: boolean;
        isAfterSale?: boolean;
        isCancelled?: boolean;
        status?: string;
    }) {
        const where: any = {};

        if (params.startDate || params.endDate) {
            where.statsDate = {};
            if (params.startDate) where.statsDate.gte = new Date(`${params.startDate}T00:00:00.000+08:00`);
            if (params.endDate) where.statsDate.lte = new Date(`${params.endDate}T23:59:59.999+08:00`);
        }

        if (params.billingMode) where.billingMode = params.billingMode;
        if (params.orderType) where.orderType = params.orderType;
        if (params.projectId) where.projectId = Number(params.projectId);
        if (params.bizLine) where.bizLine = params.bizLine;
        if (params.customerUserId) where.customerUserId = Number(params.customerUserId);

        if (typeof params.isComplained === 'boolean') where.isComplained = params.isComplained;
        if (typeof params.isAfterSale === 'boolean') where.isAfterSale = params.isAfterSale;
        if (typeof params.isCancelled === 'boolean') where.isCancelled = params.isCancelled;

        if (params.status) where.status = params.status;

        return where;
    }

    private formatSummary(agg: any, totalCount = 0) {
        const receivableAmountTotal = this.round2(agg?._sum?.receivableAmount);
        const paidAmountTotal = this.round2(agg?._sum?.paidAmount);

        const playerCostAmountTotal = this.round2(agg?._sum?.playerCostAmount);
        const csCostAmountTotal = this.round2(agg?._sum?.csCostAmount);
        const operationCostAmountTotal = this.round2(agg?._sum?.operationCostAmount);
        const channelCostAmountTotal = this.round2(agg?._sum?.channelCostAmount);

        const couponDiscountAmountTotal = this.round2(agg?._sum?.couponDiscountAmount);
        const otherDiscountAmountTotal = this.round2(agg?._sum?.otherDiscountAmount);
        const marketingCostTotal = this.round2(agg?._sum?.discountAmount);

        const afterSaleCostAmountTotal = this.round2(agg?._sum?.afterSaleCostAmount);
        const complaintPenaltyAmountTotal = this.round2(agg?._sum?.complaintPenaltyAmount);

        const grossProfitAmountTotal = this.round2(agg?._sum?.grossProfitAmount);

        const fulfillmentCostTotal = this.round2(
            playerCostAmountTotal +
            csCostAmountTotal +
            operationCostAmountTotal +
            channelCostAmountTotal,
        );

        const orderTotalCost = this.round2(
            fulfillmentCostTotal +
            marketingCostTotal +
            afterSaleCostAmountTotal +
            complaintPenaltyAmountTotal,
        );

        const grossProfitRate =
            paidAmountTotal > 0
                ? this.round2((grossProfitAmountTotal / paidAmountTotal) * 100)
                : 0;

        return {
            orderCount: Number(totalCount || 0),

            receivableAmountTotal,
            paidAmountTotal,

            playerCostAmountTotal,
            csCostAmountTotal,
            operationCostAmountTotal,
            channelCostAmountTotal,

            fulfillmentCostTotal,

            marketingCostTotal,
            couponDiscountAmountTotal,
            otherDiscountAmountTotal,

            afterSaleCostAmountTotal,
            complaintPenaltyAmountTotal,

            orderTotalCost,
            grossProfitAmountTotal,
            grossProfitRate,
        };
    }

    async dashboardSummary(dto: FinanceDashboardSummaryDto) {
        const where = this.buildWhere(dto);

        const [agg, total] = await this.prisma.$transaction([
            this.prisma.orderFinanceRecord.aggregate({
                where,
                _sum: {
                    receivableAmount: true,
                    paidAmount: true,

                    playerCostAmount: true,
                    csCostAmount: true,
                    operationCostAmount: true,
                    channelCostAmount: true,

                    discountAmount: true,
                    couponDiscountAmount: true,
                    otherDiscountAmount: true,

                    afterSaleCostAmount: true,
                    complaintPenaltyAmount: true,

                    grossProfitAmount: true,
                },
            }),
            this.prisma.orderFinanceRecord.count({ where }),
        ]);

        return {
            success: true,
            data: this.formatSummary(agg, total),
        };
    }

    async dashboardTrend(dto: FinanceDashboardTrendDto) {
        const where = this.buildWhere(dto);

        if (dto.groupBy === 'MONTH') {
            const rows = await this.prisma.orderFinanceRecord.groupBy({
                by: ['statsMonth'],
                where,
                _sum: {
                    receivableAmount: true,
                    paidAmount: true,

                    playerCostAmount: true,
                    csCostAmount: true,
                    operationCostAmount: true,
                    channelCostAmount: true,

                    discountAmount: true,
                    afterSaleCostAmount: true,
                    complaintPenaltyAmount: true,
                    grossProfitAmount: true,
                },
                _count: {
                    _all: true,
                },
                orderBy: {
                    statsMonth: 'asc',
                },
            });

            return {
                success: true,
                data: rows.map((item: any) => {
                    const playerCostAmountTotal = this.round2(item._sum?.playerCostAmount);
                    const csCostAmountTotal = this.round2(item._sum?.csCostAmount);
                    const operationCostAmountTotal = this.round2(item._sum?.operationCostAmount);
                    const channelCostAmountTotal = this.round2(item._sum?.channelCostAmount);

                    const fulfillmentCostTotal = this.round2(
                        playerCostAmountTotal +
                        csCostAmountTotal +
                        operationCostAmountTotal +
                        channelCostAmountTotal,
                    );

                    const marketingCostTotal = this.round2(item._sum?.discountAmount);
                    const afterSaleCostAmountTotal = this.round2(item._sum?.afterSaleCostAmount);
                    const complaintPenaltyAmountTotal = this.round2(item._sum?.complaintPenaltyAmount);

                    const orderTotalCost = this.round2(
                        fulfillmentCostTotal +
                        marketingCostTotal +
                        afterSaleCostAmountTotal +
                        complaintPenaltyAmountTotal,
                    );

                    return {
                        axis: item.statsMonth,
                        receivableAmountTotal: this.round2(item._sum?.receivableAmount),
                        paidAmountTotal: this.round2(item._sum?.paidAmount),

                        playerCostAmountTotal,
                        csCostAmountTotal,
                        operationCostAmountTotal,
                        channelCostAmountTotal,

                        fulfillmentCostTotal,
                        marketingCostTotal,
                        afterSaleCostAmountTotal,
                        complaintPenaltyAmountTotal,
                        orderTotalCost,
                        grossProfitAmountTotal: this.round2(item._sum?.grossProfitAmount),
                        orderCount: Number(item._count?._all || 0),
                    };
                }),
            };
        }

        const rows = await this.prisma.orderFinanceRecord.groupBy({
            by: ['statsDate'],
            where,
            _sum: {
                receivableAmount: true,
                paidAmount: true,

                playerCostAmount: true,
                csCostAmount: true,
                operationCostAmount: true,
                channelCostAmount: true,

                discountAmount: true,
                afterSaleCostAmount: true,
                complaintPenaltyAmount: true,
                grossProfitAmount: true,
            },
            _count: {
                _all: true,
            },
            orderBy: {
                statsDate: 'asc',
            },
        });

        return {
            success: true,
            data: rows.map((item: any) => {
                const playerCostAmountTotal = this.round2(item._sum?.playerCostAmount);
                const csCostAmountTotal = this.round2(item._sum?.csCostAmount);
                const operationCostAmountTotal = this.round2(item._sum?.operationCostAmount);
                const channelCostAmountTotal = this.round2(item._sum?.channelCostAmount);

                const fulfillmentCostTotal = this.round2(
                    playerCostAmountTotal +
                    csCostAmountTotal +
                    operationCostAmountTotal +
                    channelCostAmountTotal,
                );

                const marketingCostTotal = this.round2(item._sum?.discountAmount);
                const afterSaleCostAmountTotal = this.round2(item._sum?.afterSaleCostAmount);
                const complaintPenaltyAmountTotal = this.round2(item._sum?.complaintPenaltyAmount);

                const orderTotalCost = this.round2(
                    fulfillmentCostTotal +
                    marketingCostTotal +
                    afterSaleCostAmountTotal +
                    complaintPenaltyAmountTotal,
                );

                return {
                    axis: this.toDateStr(item.statsDate),
                    receivableAmountTotal: this.round2(item._sum?.receivableAmount),
                    paidAmountTotal: this.round2(item._sum?.paidAmount),

                    playerCostAmountTotal,
                    csCostAmountTotal,
                    operationCostAmountTotal,
                    channelCostAmountTotal,

                    fulfillmentCostTotal,
                    marketingCostTotal,
                    afterSaleCostAmountTotal,
                    complaintPenaltyAmountTotal,
                    orderTotalCost,
                    grossProfitAmountTotal: this.round2(item._sum?.grossProfitAmount),
                    orderCount: Number(item._count?._all || 0),
                };
            }),
        };
    }

    async dashboardCostStructure(dto: FinanceDashboardCostStructureDto) {
        const where = this.buildWhere(dto);

        const agg = await this.prisma.orderFinanceRecord.aggregate({
            where,
            _sum: {
                playerCostAmount: true,
                csCostAmount: true,
                operationCostAmount: true,
                channelCostAmount: true,
                discountAmount: true,
                afterSaleCostAmount: true,
                complaintPenaltyAmount: true,
            },
        });

        const items = [
            {
                type: 'PLAYER_COST',
                name: '打手成本',
                amount: this.round2(agg._sum?.playerCostAmount),
            },
            {
                type: 'CS_COST',
                name: '客服成本',
                amount: this.round2(agg._sum?.csCostAmount),
            },
            {
                type: 'OPERATION_COST',
                name: '运营成本',
                amount: this.round2(agg._sum?.operationCostAmount),
            },
            {
                type: 'CHANNEL_COST',
                name: '渠道成本',
                amount: this.round2(agg._sum?.channelCostAmount),
            },
            {
                type: 'MARKETING_COST',
                name: '营销成本',
                amount: this.round2(agg._sum?.discountAmount),
            },
            {
                type: 'AFTER_SALE_COST',
                name: '售后成本',
                amount: this.round2(agg._sum?.afterSaleCostAmount),
            },
            {
                type: 'COMPLAINT_COST',
                name: '赔付成本',
                amount: this.round2(agg._sum?.complaintPenaltyAmount),
            },
        ];

        return {
            success: true,
            data: {
                items,
            },
        };
    }

    async dashboardDailyOverview(dto: { startDate?: string; endDate?: string }) {
        const { startAt, endAt } = this.buildPaymentRange(dto);
        const rows = await this.prisma.order.findMany({
            where: {
                paymentTime: { gte: startAt, lte: endAt },
                isPaid: true,
            },
            select: {
                id: true,
                orderSource: true,
                isGifted: true,
                receivableAmount: true,
                paidAmount: true,
                paymentTime: true,
            },
            orderBy: { paymentTime: 'asc' },
        });

        const dayMap = new Map<
            string,
            {
                axis: string;
                orderCount: number;
                receivableAmountTotal: number;
                paidAmountTotal: number;
                settlementBaseAmountTotal: number;
                grossProfitAmountTotal: number;
                sourceMap: Map<
                    string,
                    {
                        source: string;
                        label: string;
                        orderCount: number;
                        receivableAmount: number;
                        paidAmount: number;
                        settlementBaseAmount: number;
                        grossProfitAmount: number;
                    }
                >;
            }
        >();

        for (const row of rows) {
            const axis = this.toDateStr(row.paymentTime || new Date());
            const source = String(row.orderSource || '').trim() || 'CUSTOMER_SERVICE_MANUAL';
            const label = this.getOrderSourceLabel(source);
            const cashAmount = this.getCashAmount(row);
            const receivableAmount = this.round2(Number(row.receivableAmount ?? 0));
            const settlementBaseAmount = this.round2(receivableAmount);
            const grossProfitAmount = this.round2(cashAmount - settlementBaseAmount);

            if (!dayMap.has(axis)) {
                dayMap.set(axis, {
                    axis,
                    orderCount: 0,
                    receivableAmountTotal: 0,
                    paidAmountTotal: 0,
                    settlementBaseAmountTotal: 0,
                    grossProfitAmountTotal: 0,
                    sourceMap: new Map(),
                });
            }

            const bucket = dayMap.get(axis)!;
            bucket.orderCount += 1;
            bucket.receivableAmountTotal = this.round2(bucket.receivableAmountTotal + receivableAmount);
            bucket.paidAmountTotal = this.round2(bucket.paidAmountTotal + cashAmount);
            bucket.settlementBaseAmountTotal = this.round2(bucket.settlementBaseAmountTotal + settlementBaseAmount);
            bucket.grossProfitAmountTotal = this.round2(bucket.grossProfitAmountTotal + grossProfitAmount);

            if (!bucket.sourceMap.has(source)) {
                bucket.sourceMap.set(source, {
                    source,
                    label,
                    orderCount: 0,
                    receivableAmount: 0,
                    paidAmount: 0,
                    settlementBaseAmount: 0,
                    grossProfitAmount: 0,
                });
            }

            const sourceBucket = bucket.sourceMap.get(source)!;
            sourceBucket.orderCount += 1;
            sourceBucket.receivableAmount = this.round2(sourceBucket.receivableAmount + receivableAmount);
            sourceBucket.paidAmount = this.round2(sourceBucket.paidAmount + cashAmount);
            sourceBucket.settlementBaseAmount = this.round2(sourceBucket.settlementBaseAmount + settlementBaseAmount);
            sourceBucket.grossProfitAmount = this.round2(sourceBucket.grossProfitAmount + grossProfitAmount);
        }

        const dailyRows = Array.from(dayMap.values())
            .sort((a, b) => a.axis.localeCompare(b.axis))
            .map((item) => ({
                axis: item.axis,
                orderCount: item.orderCount,
                receivableAmountTotal: this.round2(item.receivableAmountTotal),
                paidAmountTotal: this.round2(item.paidAmountTotal),
                settlementBaseAmountTotal: this.round2(item.settlementBaseAmountTotal),
                grossProfitAmountTotal: this.round2(item.grossProfitAmountTotal),
                sourceItems: Array.from(item.sourceMap.values())
                    .sort((a, b) => b.paidAmount - a.paidAmount)
                    .map((source) => ({
                        ...source,
                        receivableAmount: this.round2(source.receivableAmount),
                        paidAmount: this.round2(source.paidAmount),
                        settlementBaseAmount: this.round2(source.settlementBaseAmount),
                        grossProfitAmount: this.round2(source.grossProfitAmount),
                    })),
            }));

        const summary = dailyRows.reduce(
            (acc, row) => {
                acc.orderCount += row.orderCount;
                acc.receivableAmountTotal = this.round2(acc.receivableAmountTotal + row.receivableAmountTotal);
                acc.paidAmountTotal = this.round2(acc.paidAmountTotal + row.paidAmountTotal);
                acc.settlementBaseAmountTotal = this.round2(
                    acc.settlementBaseAmountTotal + row.settlementBaseAmountTotal,
                );
                acc.grossProfitAmountTotal = this.round2(acc.grossProfitAmountTotal + row.grossProfitAmountTotal);
                return acc;
            },
            {
                orderCount: 0,
                receivableAmountTotal: 0,
                paidAmountTotal: 0,
                settlementBaseAmountTotal: 0,
                grossProfitAmountTotal: 0,
            },
        );

        return {
            success: true,
            data: {
                range: {
                    startDate: this.toDateStr(startAt),
                    endDate: this.toDateStr(endAt),
                },
                rows: dailyRows,
                summary,
            },
        };
    }

    async dashboardShiftOverview(dto: { date: string; dispatcherId?: number; currentOrderId?: number }) {
        if (!dto?.date) {
            return {
                success: true,
                data: {
                    date: '',
                    currentDispatcherOrderCount: 0,
                    currentDispatcherPaidAmount: 0,
                    currentDispatcherSourceItems: [],
                    otherCsOrderCount: 0,
                    otherCsPaidAmount: 0,
                    otherCsSourceItems: [],
                    totalOrderCount: 0,
                    totalReceivableAmount: 0,
                    totalPaidAmount: 0,
                    wechatRealTimeAmount: 0,
                },
            };
        }

        const { startAt, endAt } = this.buildPaymentRange({ date: dto.date });
        const rows = await this.prisma.order.findMany({
            where: {
                paymentTime: { gte: startAt, lte: endAt },
                isPaid: true,
            },
            select: {
                id: true,
                orderSource: true,
                isGifted: true,
                receivableAmount: true,
                paidAmount: true,
                dispatcherId: true,
                dispatcher: {
                    select: {
                        id: true,
                        userType: true,
                    },
                },
            },
            orderBy: { paymentTime: 'asc' },
        });

        const manualSourceSet = new Set([
            'THIRD_PARTY_TRANSFER',
            'CUSTOMER_SERVICE_MANUAL',
            'OFFICIAL_ACCOUNT',
        ]);
        const isManualLike = (source: string) => manualSourceSet.has(source);

        const makeSourceBucket = () =>
            new Map<
                string,
                {
                    source: string;
                    label: string;
                    orderCount: number;
                    receivableAmount: number;
                    paidAmount: number;
                }
            >();

        const sourceAccum = (
            bucket: Map<
                string,
                {
                    source: string;
                    label: string;
                    orderCount: number;
                    receivableAmount: number;
                    paidAmount: number;
                }
            >,
            source: string,
            receivableAmount: number,
            paidAmount: number,
        ) => {
            const label = this.getOrderSourceLabel(source);
            if (!bucket.has(source)) {
                bucket.set(source, {
                    source,
                    label,
                    orderCount: 0,
                    receivableAmount: 0,
                    paidAmount: 0,
                });
            }
            const cur = bucket.get(source)!;
            cur.orderCount += 1;
            cur.receivableAmount = this.round2(cur.receivableAmount + receivableAmount);
            cur.paidAmount = this.round2(cur.paidAmount + paidAmount);
        };

        const currentDispatcherId = Number(dto.dispatcherId || 0) || null;
        let currentDispatcherOrderCount = 0;
        let currentDispatcherPaidAmount = 0;
        const currentDispatcherSourceMap = makeSourceBucket();

        let otherCsOrderCount = 0;
        let otherCsPaidAmount = 0;
        const otherCsSourceMap = makeSourceBucket();

        let totalOrderCount = 0;
        let totalReceivableAmount = 0;
        let totalPaidAmount = 0;
        let wechatRealTimeAmount = 0;

        for (const row of rows) {
            const source = String(row.orderSource || '').trim() || 'CUSTOMER_SERVICE_MANUAL';
            const receivableAmount = this.round2(Number(row.receivableAmount ?? 0));
            const paidAmount = this.getCashAmount(row);
            const settlementBaseAmount = this.round2(receivableAmount);
            const isManualLikeOrder = isManualLike(source);

            totalOrderCount += 1;
            totalReceivableAmount = this.round2(totalReceivableAmount + receivableAmount);
            totalPaidAmount = this.round2(totalPaidAmount + paidAmount);
            wechatRealTimeAmount = this.round2(wechatRealTimeAmount + paidAmount);

            const dispatcherId = Number(row.dispatcherId || 0) || null;
            const dispatcherType = String(row.dispatcher?.userType || '').trim();
            const isCustomerService = dispatcherType === 'CUSTOMER_SERVICE';

            if (currentDispatcherId && dispatcherId === currentDispatcherId && isManualLikeOrder) {
                currentDispatcherOrderCount += 1;
                currentDispatcherPaidAmount = this.round2(currentDispatcherPaidAmount + paidAmount);
                sourceAccum(currentDispatcherSourceMap, source, receivableAmount, paidAmount);
            } else if (isCustomerService && dispatcherId !== currentDispatcherId && isManualLikeOrder) {
                otherCsOrderCount += 1;
                otherCsPaidAmount = this.round2(otherCsPaidAmount + paidAmount);
                sourceAccum(otherCsSourceMap, source, receivableAmount, paidAmount);
            }
        }

        return {
            success: true,
            data: {
                date: dto.date,
                currentDispatcherOrderCount,
                currentDispatcherPaidAmount: this.round2(currentDispatcherPaidAmount),
                currentDispatcherSourceItems: Array.from(currentDispatcherSourceMap.values()),
                otherCsOrderCount,
                otherCsPaidAmount: this.round2(otherCsPaidAmount),
                otherCsSourceItems: Array.from(otherCsSourceMap.values()),
                totalOrderCount,
                totalReceivableAmount: this.round2(totalReceivableAmount),
                totalPaidAmount: this.round2(totalPaidAmount),
                wechatRealTimeAmount: this.round2(wechatRealTimeAmount),
            },
        };
    }

    async dashboardReconciliation(dto: { startDate?: string; endDate?: string }, transaction?: Prisma.TransactionClient) {
        const range = receiptRange(dto);
        const timeWhere = { gte: range.startAt, lt: range.endAt };
        // 同一数据库快照读取，避免补收事务提交时重复统计旧订单与新流水。
        const read = async (tx: Prisma.TransactionClient) => {
            const [orders, snapshots, recharges, refunds, balances] = await Promise.all([
                tx.order.findMany({
                    where: { paymentTime: timeWhere, isPaid: true, isGifted: false },
                    select: { ...storedFields, id: true, autoSerial: true, orderSource: true, status: true, paidAmount: true, paymentTime: true,
                        dispatcherId: true, dispatcher: { select: { name: true, userType: true } },
                        refunds: { where: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } },
                            select: { status: true, amount: true, refundedAt: true, refundType: true, remainingAmount: true, externalRefundId: true } },
                        latestPayment: { select: {
                            channel: true, paymentNo: true, clientSn: true, providerSn: true, transactionId: true,
                        } } },
                }),
                tx.orderReceipt.findMany({ where: { paidAt: timeWhere } }),
                tx.memberRechargeOrder.findMany({
                    where: { status: 'SUCCESS', paidAt: timeWhere },
                    select: { id: true, rechargeNo: true, payAmount: true, channel: true, paidAt: true, operatorId: true,
                        transactionId: true, notifyRaw: true },
                }),
                tx.orderRefund.findMany({
                    where: { status: 'SUCCESS', refundedAt: timeWhere },
                    select: { id: true, refundNo: true, externalRefundId: true, orderId: true, amount: true, channel: true, refundedAt: true,
                        order: { select: { ...storedFields, autoSerial: true, orderSource: true, status: true, dispatcherId: true,
                            dispatcher: { select: { name: true, userType: true } },
                            latestPayment: { select: { paymentNo: true, clientSn: true, providerSn: true, transactionId: true } } } } },
                }),
                tx.sqbFollowUp.findMany({
                    where: { day: { gte: range.startDate, lte: range.endDate }, action: { in: ['balance_note','balance_credit','other_income'] } },
                    select: { caseId: true, action: true, snapshot: true, operatorId: true },
                }),
            ]);
            const snapshotOrderIds = [...new Set(snapshots.map((item) => Number(item.orderId)).filter(Boolean))];
            const snapshotOrders = snapshotOrderIds.length
                ? await tx.order.findMany({
                    where: { id: { in: snapshotOrderIds } },
                    select: { ...storedFields, id: true, status: true,
                        refunds: { where: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } },
                            select: { status: true, amount: true, refundedAt: true, refundType: true, remainingAmount: true, externalRefundId: true } },
                        latestPayment: { select: {
                        paymentNo: true, clientSn: true, providerSn: true, transactionId: true,
                    } } },
                })
                : [];
            const snapshotOrderMap = new Map(snapshotOrders.map((item) => [item.id, {
                stored: isStored(item), payment: item.latestPayment,
                orderStatus: item.status,
                refundStatus: item.refunds?.some((refund) => refund.status === 'SUCCESS') ? 'SUCCESS'
                    : item.refunds?.some((refund) => refund.status === 'MANUAL_REQUIRED') ? 'MANUAL_REQUIRED' : null,
                pendingPartial: pendingPartial(item.refunds),
                refundAmount: item.refunds?.reduce((sum, refund) => sum + Number(refund.amount || 0), 0) || 0,
            }]));
            const tracked = orders.length ? await tx.orderReceipt.findMany({
                where: { orderId: { in: orders.map((o) => o.id) }, kind: 'INITIAL' }, select: { orderId: true },
            }) : [];
            const trackedIds = new Set(tracked.map((o) => o.orderId));
            const items: ReceiptItem[] = orders.filter((o) => !trackedIds.has(o.id)).map((o) => ({
                receiptId: `ORDER:${o.id}`, kind: 'INITIAL', orderId: o.id, autoSerial: o.autoSerial,
                paymentTime: o.paymentTime!, paidAmount: Number(o.paidAmount),
                orderSource: o.orderSource || 'CUSTOMER_SERVICE_MANUAL',
                channel: isStored(o) ? 'BALANCE' : o.latestPayment?.channel || (o.orderSource === 'MINIAPP_SELF_SERVICE' ? 'MINIAPP_WECHAT' : 'MANUAL_SHOUQIANBA'),
                paymentNo: o.latestPayment?.paymentNo, clientSn: o.latestPayment?.clientSn,
                providerSn: o.latestPayment?.providerSn, transactionId: o.latestPayment?.transactionId,
                orderStatus: o.status,
                refundStatus: o.refunds?.some((item) => item.status === 'SUCCESS') ? 'SUCCESS'
                    : o.refunds?.some((item) => item.status === 'MANUAL_REQUIRED') ? 'MANUAL_REQUIRED' : null,
                pendingPartial: pendingPartial(o.refunds),
                refundAmount: o.refunds?.reduce((sum, item) => sum + Number(item.amount || 0), 0) || 0,
                dispatcherId: o.dispatcherId, dispatcherName: o.dispatcher?.name, dispatcherUserType: o.dispatcher?.userType,
            }));
            for (const s of snapshots) {
                const snapshotOrder = snapshotOrderMap.get(s.orderId);
                const payment = snapshotOrder?.payment;
                items.push({
                    receiptId: s.receiptKey, kind: s.kind, orderId: s.orderId, autoSerial: s.autoSerial,
                    paymentTime: s.paidAt, paidAmount: Number(s.amount), orderSource: s.orderSource, channel: snapshotOrder?.stored ? 'BALANCE' : s.channel,
                    paymentNo: payment?.paymentNo, clientSn: payment?.clientSn,
                    providerSn: payment?.providerSn, transactionId: payment?.transactionId,
                    orderStatus: snapshotOrder?.orderStatus,
                    refundStatus: snapshotOrder?.refundStatus,
                    refundAmount: snapshotOrder?.refundAmount,
                    pendingPartial: snapshotOrder?.pendingPartial,
                    dispatcherId: s.dispatcherId, dispatcherName: s.dispatcherName, dispatcherUserType: s.dispatcherType,
                });
            }
            // A held balance is cash already received, but it is not spendable in a member wallet.
            // After transfer only the settled recharge supplies the original receipt.
            const posted = new Set(balances.filter(b => b.action === 'balance_credit').map(b => b.caseId));
            for (const b of balances) {
                if (!['balance_note','other_income'].includes(b.action) || posted.has(b.caseId)) continue;
                const {bill, balance} = b.snapshot as any;
                items.push({ receiptId: 'CREDIT:' + bill.key, kind: b.action==='other_income'?'OTHER_INCOME':'BALANCE_NOTE', autoSerial: (b.action==='other_income'?'其他收入 ':'留存 ') + bill.refs[0],
                    paymentTime: new Date(bill.time.replace(' ', 'T') + '+08:00'), paidAmount: balance.cents / 100,
                    channel: 'MANUAL', orderSource: 'SQB_BALANCE', dispatcherId: b.operatorId });
            }
            for (const r of recharges) {
                // 微信实付优先用回调总金额（分），防止测试支付把套餐面值计入收入。
                const raw = r.notifyRaw as any;
                const actualFen = r.channel !== 'MANUAL' ? raw?.amount?.total : undefined;
                const paidAmount = Number.isFinite(actualFen) && actualFen >= 0 ? actualFen / 100 : Number(r.payAmount);
                const key = r.channel === 'MANUAL' && r.rechargeNo.startsWith('RC-SQB-') && raw?.sqbBalanceKey;
                items.push({ receiptId: key ? 'CREDIT:' + key : `RECHARGE:${r.id}`, kind: 'RECHARGE', autoSerial: r.rechargeNo,
                    paymentTime: r.paidAt!, paidAmount, channel: r.channel, orderSource: 'MEMBER_RECHARGE',
                    transactionId: r.transactionId,
                    dispatcherId: r.operatorId });
            }
            for (const r of refunds) {
                items.push({
                    receiptId: `REFUND:${r.id}`, refundNo:r.refundNo, externalRefundId:r.externalRefundId, kind: 'REFUND', orderId: r.orderId,
                    autoSerial: r.order.autoSerial, paymentTime: r.refundedAt!, paidAmount: -Number(r.amount),
                    refundAmount: Number(r.amount), refundStatus: 'SUCCESS', orderStatus: r.order.status,
                    channel: isStored(r.order) ? 'BALANCE' : r.channel, orderSource: r.order.orderSource || 'CUSTOMER_SERVICE_MANUAL',
                    paymentNo: r.order.latestPayment?.paymentNo, clientSn: r.order.latestPayment?.clientSn,
                    providerSn: r.order.latestPayment?.providerSn, transactionId: r.order.latestPayment?.transactionId,
                    dispatcherId: r.order.dispatcherId, dispatcherName: r.order.dispatcher?.name,
                    dispatcherUserType: r.order.dispatcher?.userType,
                });
            }
            return { success: true, data: { range: { startDate: range.startDate, endDate: range.endDate },
                ...reconcileReceipts(items) } };
        };
        return transaction ? read(transaction) : this.prisma.$transaction(read, { isolationLevel: 'RepeatableRead' });
    }

    async recordsList(dto: FinanceRecordListDto) {
        const page = Math.max(1, Number(dto.page || 1));
        const pageSize = Math.min(200, Math.max(1, Number(dto.pageSize || 20)));
        const skip = (page - 1) * pageSize;

        const where = this.buildWhere(dto);

        const [list, total, agg] = await this.prisma.$transaction([
            this.prisma.orderFinanceRecord.findMany({
                where,
                skip,
                take: pageSize,
                orderBy: [{ statsDate: 'desc' }, { id: 'desc' }],
            }),
            this.prisma.orderFinanceRecord.count({ where }),
            this.prisma.orderFinanceRecord.aggregate({
                where,
                _sum: {
                    receivableAmount: true,
                    paidAmount: true,

                    playerCostAmount: true,
                    csCostAmount: true,
                    operationCostAmount: true,
                    channelCostAmount: true,

                    discountAmount: true,
                    couponDiscountAmount: true,
                    otherDiscountAmount: true,

                    afterSaleCostAmount: true,
                    complaintPenaltyAmount: true,

                    grossProfitAmount: true,
                },
            }),
        ]);

        const baseSummary = this.formatSummary(agg, total);
        const hasDimensionFilter = Boolean(
            dto.billingMode || dto.orderType || dto.projectId || dto.bizLine || dto.customerUserId ||
            typeof dto.isComplained === 'boolean' || typeof dto.isAfterSale === 'boolean' ||
            typeof dto.isCancelled === 'boolean' || dto.status,
        );
        let summary: any = baseSummary;
        if (!hasDimensionFilter) {
            const reconciliation = await this.dashboardReconciliation({ startDate: dto.startDate, endDate: dto.endDate });
            const range = receiptRange({ startDate: dto.startDate, endDate: dto.endDate });
            const refundAgg = await this.prisma.orderRefund.aggregate({
                where: {
                    status: 'SUCCESS',
                    channel: { notIn: ['BALANCE','SQB_DUPLICATE_VOID'] },
                    refundedAt: { gte: range.startAt, lt: range.endAt },
                },
                _sum: { amount: true },
                _count: { _all: true },
            });
            summary = mergeFinanceCashFlowSummary(
                baseSummary,
                reconciliation.data.summary,
                refundAgg?._sum?.amount,
                refundAgg?._count?._all,
            );
        }

        return {
            success: true,
            data: {
                list: list.map((item: any) => ({
                    ...item,
                    statsDate: this.toDateStr(item.statsDate),
                    createdAt: item.createdAt,
                    updatedAt: item.updatedAt,
                })),
                total,
                page,
                pageSize,
                summary,
            },
        };
    }
}

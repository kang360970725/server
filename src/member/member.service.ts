import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  CouponTemplateStatus,
  MemberPointBizType,
  MemberPointDirection,
  Prisma,
  PrismaClient,
  UserCouponStatus,
  UserType,
  WalletBizType,
  WalletDirection,
  WalletTxStatus,
  WechatBindingPlatform,
} from '@prisma/client';
import { createHash } from 'crypto';
import { get as httpGet } from 'http';
import { get as httpsGet } from 'https';
import { PrismaService } from '../prisma/prisma.service';
import { WalletService } from '../wallet/wallet.service';
import { WechatPayService } from '../mini/wechat-pay.service';
import { SystemConfigService } from '../system-config/system-config.service';
import { normalizeRechargeCouponBenefits } from './member-recharge-benefits';
import { MemberBenefitsService } from './member-benefits.service';

type PrismaTx = PrismaClient | Prisma.TransactionClient;

@Injectable()
export class MemberService {
  private readonly logger = new Logger(MemberService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly walletService: WalletService,
    private readonly wechatPayService: WechatPayService,
    private readonly systemConfigService: SystemConfigService,
    private readonly memberBenefitsService: MemberBenefitsService,
  ) {}

  private getDb(tx?: PrismaTx) {
    return (tx as any) ?? this.prisma;
  }

  private requestWechatJson(url: string, timeoutMs = 8000): Promise<any> {
    return new Promise((resolve, reject) => {
      const requestUrl = new URL(url);
      const requestGet = requestUrl.protocol === 'http:' ? httpGet : httpsGet;
      const request = requestGet(url, { family: 4, timeout: timeoutMs, headers: { Accept: 'application/json' } }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        response.on('end', () => {
          const statusCode = Number(response.statusCode || 0);
          const raw = Buffer.concat(chunks).toString('utf8');
          if (statusCode < 200 || statusCode >= 300) {
            const error: any = new Error(`微信接口 HTTP ${statusCode || 'unknown'}`);
            error.code = `WECHAT_HTTP_${statusCode || 'UNKNOWN'}`;
            return reject(error);
          }
          try { resolve(JSON.parse(raw)); }
          catch (cause: any) {
            const error: any = new Error('微信接口返回内容无法解析');
            error.code = 'WECHAT_INVALID_JSON';
            error.cause = cause;
            reject(error);
          }
        });
      });
      request.on('timeout', () => {
        const error: any = new Error(`微信接口连接超时（${timeoutMs}ms）`);
        error.code = 'WECHAT_REQUEST_TIMEOUT';
        request.destroy(error);
      });
      request.on('error', reject);
    });
  }

  private getWechatApiBaseUrl() {
    const configured = String(process.env.WECHAT_API_BASE_URL || '').trim().replace(/\/$/, '');
    if (configured) {
      const parsed = new URL(configured);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.hostname !== 'api.weixin.qq.com') {
        throw new BadRequestException('WECHAT_API_BASE_URL 必须指向 api.weixin.qq.com');
      }
      return configured;
    }

    const isWechatCloudRun =
      String(process.env.NODE_ENV || '').toLowerCase() === 'production' &&
      Boolean(String(process.env.TCB_ENV_ID || '').trim());
    return isWechatCloudRun ? 'http://api.weixin.qq.com' : 'https://api.weixin.qq.com';
  }

  private toAmount(value: Prisma.Decimal | number | string | null | undefined) {
    return Number(value ?? 0);
  }

  private round2(value: number) {
    return Math.round(Number(value || 0) * 100) / 100;
  }

  private isPremiumMemberCode(code: string) {
    return /(\d)\1{2,}/.test(String(code || ''));
  }

  private async generateMemberCode(tx?: PrismaTx) {
    const db = this.getDb(tx);
    const rows = await db.memberProfile.findMany({
      where: {
        memberCode: {
          gte: '15000000',
          lte: '99999999',
        },
      },
      select: { memberCode: true },
      orderBy: { memberCode: 'desc' },
      take: 200,
    });
    const existing = new Set(rows.map((row: any) => String(row.memberCode || '')));
    const maxCode = rows
      .map((row: any) => Number(row.memberCode))
      .filter((value: number) => Number.isFinite(value))
      .reduce((max: number, value: number) => Math.max(max, value), 14999999);

    for (let next = Math.max(15000000, maxCode + 1); next <= 99999999; next += 1) {
      const code = String(next).padStart(8, '0');
      if (this.isPremiumMemberCode(code) || existing.has(code)) continue;
      const conflict = await db.memberProfile.findUnique({ where: { memberCode: code } });
      if (!conflict) return code;
    }

    throw new BadRequestException('会员码号段已用尽，请调整会员码生成规则');
  }

  private normalizeLevelCode(code: string) {
    return String(code || '').trim().toUpperCase();
  }

  private normalizeBenefits(input: any) {
    if (Array.isArray(input)) {
      return input
        .map((item) => String(item || '').trim())
        .filter(Boolean)
        .slice(0, 50);
    }
    if (typeof input === 'string') {
      return input
        .split('\n')
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 50);
    }
    return [];
  }

  private normalizeRechargeCouponBenefits(input: any) {
    return normalizeRechargeCouponBenefits(input);
  }

  private normalizeOptionalDate(input: any) {
    if (input === undefined) return undefined;
    if (input === null || input === '') return null;
    const date = new Date(input);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('充值方案有效期格式错误');
    return date;
  }

  private assertRechargePlanPeriod(effectiveFrom?: Date | null, effectiveTo?: Date | null) {
    if (effectiveFrom && effectiveTo && effectiveFrom.getTime() > effectiveTo.getTime()) {
      throw new BadRequestException('充值方案生效时间不能晚于截止时间');
    }
  }

  private assertRechargePlanUsable(plan: any) {
    if (!plan || !plan.enabled) throw new BadRequestException('充值方案不存在或已停用');
    const now = new Date();
    if (plan.effectiveFrom && new Date(plan.effectiveFrom).getTime() > now.getTime()) {
      throw new BadRequestException('充值方案尚未生效');
    }
    if (plan.effectiveTo && new Date(plan.effectiveTo).getTime() < now.getTime()) {
      throw new BadRequestException('充值方案已截止');
    }
  }

  private async grantRechargeCouponBenefits(
    input: { userId: number; sourceId: number; couponBenefits: Array<{ templateId: number; count: number }> },
    tx: PrismaTx,
  ) {
    const couponBenefits = this.normalizeRechargeCouponBenefits(input?.couponBenefits);
    if (!couponBenefits.length) return [];

    const templateIds = couponBenefits.map((item) => item.templateId);
    const templates = await (tx as any).couponTemplate.findMany({
      where: { id: { in: templateIds } },
    });
    const templateMap = new Map<number, any>(templates.map((item: any) => [Number(item.id), item]));
    const now = new Date();
    const grantedRows: any[] = [];

    for (const benefit of couponBenefits) {
      const template = templateMap.get(Number(benefit.templateId));
      if (!template) throw new NotFoundException(`优惠券模板不存在：${benefit.templateId}`);
      if (template.status !== CouponTemplateStatus.ACTIVE) {
        throw new BadRequestException(`优惠券模板未生效：${template.name || benefit.templateId}`);
      }
      if (template.startAt && now < template.startAt) {
        throw new BadRequestException(`优惠券模板尚未开始：${template.name || benefit.templateId}`);
      }
      if (template.endAt && now > template.endAt) {
        throw new BadRequestException(`优惠券模板已过期：${template.name || benefit.templateId}`);
      }
      if (template.totalLimit && Number(template.issuedCount || 0) + Number(benefit.count || 0) > Number(template.totalLimit)) {
        throw new BadRequestException(`优惠券模板库存不足：${template.name || benefit.templateId}`);
      }
      const expiresAt = template.endAt || null;
      const createRows = Array.from({ length: Number(benefit.count || 0) }).map(() => ({
        userId: Number(input.userId),
        templateId: Number(template.id),
        status: UserCouponStatus.UNUSED,
        receivedAt: now,
        expiresAt,
        sourceType: 'MEMBER_RECHARGE_ORDER',
        sourceId: Number(input.sourceId),
      }));
      if (createRows.length) {
        await (tx as any).userCoupon.createMany({ data: createRows });
        await (tx as any).couponTemplate.update({
          where: { id: Number(template.id) },
          data: { issuedCount: { increment: createRows.length } },
        });
        grantedRows.push({
          templateId: Number(template.id),
          templateName: String(template.name || ''),
          count: createRows.length,
        });
      }
    }

    if (grantedRows.length) {
      await (tx as any).userLog.create({
        data: {
          userId: Number(input.userId),
          action: 'MEMBER_RECHARGE_GIFT_COUPONS',
          targetType: 'MEMBER_RECHARGE_ORDER',
          targetId: Number(input.sourceId),
          newData: { couponBenefits: grantedRows } as any,
          remark: '会员充值赠送优惠券',
        },
      });
    }

    return grantedRows;
  }

  private async applyGrowthReward(
    input: { userId: number; growthValue: number; sourceType: string; sourceId?: number; remark?: string },
    tx: PrismaTx,
  ) {
    const growthValue = Math.max(0, Math.floor(Number(input?.growthValue || 0)));
    if (growthValue <= 0) return null;

    await this.ensureUserAssets(Number(input.userId), tx as any);
    const profile = await (tx as any).memberProfile.findUnique({ where: { userId: Number(input.userId) } });
    const totalRechargeAmount = this.round2(this.toAmount(profile?.totalRechargeAmount));
    const annualContribution = Number(profile?.annualContribution || 0) + growthValue;
    const updated = await (tx as any).memberProfile.update({
      where: { userId: Number(input.userId) },
      data: {
        annualContribution,
      },
    });

    await (tx as any).userLog.create({
      data: {
        userId: Number(input.userId),
        action: 'MEMBER_GROWTH_CHANGE',
        targetType: String(input.sourceType || 'MEMBER'),
        targetId: input.sourceId ?? null,
        newData: {
          change: growthValue,
          annualContribution: Number(updated?.annualContribution || 0),
          levelCode: String(updated?.levelCode || 'V0'),
        } as any,
        remark: input.remark ? String(input.remark).slice(0, 255) : '会员成长值增加',
      },
    });

    return updated;
  }

  private normalizeGameCategoryId(input: any) {
    return String(input || '').trim();
  }

  private normalizeGameCategoryName(input: any) {
    return String(input || '').trim().slice(0, 120);
  }

  private normalizeGameUniqueId(input: any) {
    return String(input || '').trim().slice(0, 64);
  }

  private normalizeGameNickname(input: any) {
    const value = String(input || '').trim();
    return value ? value.slice(0, 64) : '';
  }

  private isGameNumericId(value: string) {
    return /^[0-9]{1,64}$/.test(String(value || '').trim());
  }

  private getTopLevelGameCategories(tree: any[]) {
    return (Array.isArray(tree) ? tree : [])
      .map((item: any) => ({
        id: this.normalizeGameCategoryId(item?.id),
        name: this.normalizeGameCategoryName(item?.name || item?.label || item?.title),
      }))
      .filter((item) => item.id && item.name);
  }

  private toMiniGameCardView(card: any) {
    return {
      id: Number(card?.id || 0),
      gameCategoryId: this.normalizeGameCategoryId(card?.gameCategoryId),
      gameCategoryName: this.normalizeGameCategoryName(card?.gameCategoryName),
      gameUniqueId: this.normalizeGameUniqueId(card?.gameUniqueId),
      gameNickname: this.normalizeGameNickname(card?.gameNickname),
      isPrimary: Boolean(card?.isPrimary),
      createdAt: card?.createdAt || null,
      updatedAt: card?.updatedAt || null,
    };
  }

  private async resolveMiniOrderGameCategory(projectId: number) {
    const normalizedProjectId = Number(projectId || 0);
    if (!normalizedProjectId) return null;
    const project = await this.prisma.gameProject.findUnique({
      where: { id: normalizedProjectId },
      select: {
        id: true,
        name: true,
        gameType: true,
      },
    });
    if (!project) {
      throw new BadRequestException('项目不存在');
    }
    const gameCategoryId = this.normalizeGameCategoryId(project.gameType);
    if (!gameCategoryId) {
      throw new BadRequestException('当前商品未配置所属游戏，暂时无法使用游戏名片');
    }
    return {
      projectId: project.id,
      projectName: String(project.name || '').trim(),
      gameCategoryId,
    };
  }

  private buildMiniGameCardFormMeta(params?: {
    lockedCategoryId?: string | null;
    lockedCategoryName?: string | null;
    allowCategorySelect?: boolean;
  }) {
    const lockedCategoryId = this.normalizeGameCategoryId(params?.lockedCategoryId);
    const lockedCategoryName = this.normalizeGameCategoryName(params?.lockedCategoryName);
    const allowCategorySelect = params?.allowCategorySelect !== false;
    return {
      mode: allowCategorySelect ? 'FREE_CREATE' : 'ORDER_CREATE',
      allowCategorySelect,
      submitButton: {
        text: '新增并绑定',
        fixedBottom: true,
        enabledWhenValid: true,
      },
      fields: [
        {
          key: 'gameCategoryId',
          label: '游戏分类',
          required: true,
          requiredLabel: '必填',
          disabled: !allowCategorySelect,
          placeholder: allowCategorySelect ? '请选择游戏分类' : (lockedCategoryName || '已按商品自动锁定'),
          value: lockedCategoryId || null,
          valueLabel: lockedCategoryName || null,
        },
        {
          key: 'gameUniqueId',
          label: '游戏数字ID',
          required: true,
          requiredLabel: '必填',
          inputType: 'number',
          placeholder: '请填入游戏账号的唯一ID进行绑定',
          validation: {
            pattern: '^[0-9]{1,64}$',
            message: '请填写正确的游戏数字ID',
          },
        },
        {
          key: 'gameNickname',
          label: '游戏昵称',
          required: true,
          requiredLabel: '必填',
          inputType: 'text',
          placeholder: '请输入游戏昵称，同一游戏内不可重复',
        },
      ],
    };
  }

  private normalizePaymentTestWhitelist(input: any) {
    const toStringList = (list: any) =>
      (Array.isArray(list) ? list : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean);
    const toNumberList = (list: any) =>
      (Array.isArray(list) ? list : [])
        .map((item) => Number(item))
        .filter((item) => Number.isFinite(item) && item > 0)
        .map((item) => Math.floor(item));

    if (Array.isArray(input)) {
      return {
        userIds: [],
        phones: toStringList(input),
        openIds: [],
        unionIds: [],
      };
    }

    const row = input && typeof input === 'object' ? input : {};
    return {
      userIds: toNumberList(row.userIds),
      phones: toStringList(row.phones),
      openIds: toStringList(row.openIds),
      unionIds: toStringList(row.unionIds),
    };
  }

  private async getPaymentTestWhitelist() {
    const raw = await this.systemConfigService.getJson<any>(
      SystemConfigService.KEYS.WECHAT_PAY_TEST_WHITELIST,
      { userIds: [], phones: [], openIds: [], unionIds: [] },
    );
    return this.normalizePaymentTestWhitelist(raw);
  }

  private toLevelView(config: any) {
    return {
      ...config,
      minRechargeAmount: this.toAmount(config?.minRechargeAmount),
      minAnnualContribution: Number(config?.minAnnualContribution || 0),
      benefits: this.normalizeBenefits(config?.benefits),
    };
  }

  private async ensureDefaultLevelConfigs(tx?: PrismaTx) {
    const db = this.getDb(tx);
    const count = await db.memberLevelConfig.count();
    if (count > 0) return;

    await db.memberLevelConfig.createMany({
      data: [
        {
          code: 'V0',
          name: '初见会员',
          sortOrder: 0,
          minRechargeAmount: 0,
          minAnnualContribution: 0,
          benefits: ['基础会员身份'],
          enabled: true,
          isDefault: true,
        },
        {
          code: 'V1',
          name: '储值会员',
          sortOrder: 100,
          minRechargeAmount: 100,
          minAnnualContribution: 0,
          benefits: ['充值送余额', '积分可抵扣'],
          enabled: true,
          isDefault: false,
        },
        { code:'V4', name:'铂金会员', sortOrder:400, minRechargeAmount:3000, minAnnualContribution:0, benefits:['铂金会员名片','专属客服优先响应'], enabled:true, isDefault:false },
        { code:'V5', name:'钻石会员', sortOrder:500, minRechargeAmount:6000, minAnnualContribution:0, benefits:['钻石动态主题','稀有成就展示'], enabled:true, isDefault:false },
        { code:'V6', name:'星耀会员', sortOrder:600, minRechargeAmount:10000, minAnnualContribution:0, benefits:['星耀专属名片','最高等级身份标识'], enabled:true, isDefault:false },
        {
          code: 'V2',
          name: '黄金会员',
          sortOrder: 200,
          minRechargeAmount: 500,
          minAnnualContribution: 0,
          benefits: ['高阶会员价', '专属券包'],
          enabled: true,
          isDefault: false,
        },
        {
          code: 'V3',
          name: '黑金会员',
          sortOrder: 300,
          minRechargeAmount: 1000,
          minAnnualContribution: 0,
          benefits: ['高额储值礼', '优先服务'],
          enabled: true,
          isDefault: false,
        },
      ],
    });
  }

  private async resolveLevelConfig(totalRechargeAmount: number, _annualContribution = 0, tx?: PrismaTx) {
    const db = this.getDb(tx);
    await this.ensureDefaultLevelConfigs(tx);
    const configs = await db.memberLevelConfig.findMany({
      where: { enabled: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });

    let matched = configs.find((item: any) => item.isDefault) || configs[0] || null;
    for (const config of configs) {
      if (totalRechargeAmount >= this.toAmount(config.minRechargeAmount)) {
        matched = config;
      }
    }
    return matched;
  }

  async ensureMemberProfile(userId: number, tx?: PrismaTx) {
    const db = this.getDb(tx);
    await this.ensureDefaultLevelConfigs(tx);
    const exists = await db.memberProfile.findUnique({ where: { userId } });
    if (exists) return exists;
    const defaultLevel = await this.resolveLevelConfig(0, 0, tx);
    return db.memberProfile.create({
      data: {
        userId,
        memberCode: await this.generateMemberCode(tx),
        levelCode: String(defaultLevel?.code || 'V0'),
      },
    });
  }

  async ensurePointAccount(userId: number, tx?: PrismaTx) {
    const db = this.getDb(tx);
    const exists = await db.memberPointAccount.findUnique({ where: { userId } });
    if (exists) return exists;
    return db.memberPointAccount.create({
      data: { userId },
    });
  }

  async ensureUserAssets(userId: number, tx?: PrismaTx) {
    await Promise.all([
      this.walletService.ensureWalletAccount(userId, tx),
      this.ensureMemberProfile(userId, tx),
      this.ensurePointAccount(userId, tx),
    ]);
  }

  async upsertWechatBinding(input: {
    userId: number;
    appId: string;
    openId: string;
    unionId?: string;
    sessionKey?: string;
    nickname?: string;
    avatarUrl?: string;
    platform?: WechatBindingPlatform;
  }, tx?: PrismaTx) {
    const db = this.getDb(tx);
    const platform = input.platform ?? WechatBindingPlatform.MINIAPP;
    const openId = String(input.openId || '').trim();
    const appId = String(input.appId || '').trim();
    const unionId = String(input.unionId || '').trim();
    if (!openId || !appId) throw new BadRequestException('微信绑定参数缺失');

    const existingByOpenId = await db.userWechatBinding.findUnique({
      where: {
        platform_appId_openId: {
          platform,
          appId,
          openId,
        },
      },
    });

    if (existingByOpenId && Number(existingByOpenId.userId) !== Number(input.userId)) {
      throw new BadRequestException('该微信账号已绑定其他用户');
    }

    if (unionId) {
      const existingByUnionId = await db.userWechatBinding.findFirst({
        where: {
          unionId,
          userId: { not: Number(input.userId) },
        },
        select: { id: true, userId: true },
      });
      if (existingByUnionId) {
        throw new BadRequestException('该微信开放平台账号已绑定其他用户');
      }
    }

    return db.userWechatBinding.upsert({
      where: {
        platform_appId_openId: {
          platform,
          appId,
          openId,
        },
      },
      create: {
        userId: input.userId,
        platform,
        appId,
        openId,
        unionId: unionId || null,
        sessionKey: input.sessionKey ? String(input.sessionKey).trim() : null,
        nickname: input.nickname ? String(input.nickname).trim() : null,
        avatarUrl: input.avatarUrl ? String(input.avatarUrl).trim() : null,
        lastLoginAt: new Date(),
        lastBindAt: new Date(),
      },
      update: {
        userId: input.userId,
        ...(unionId ? { unionId } : {}),
        sessionKey: input.sessionKey ? String(input.sessionKey).trim() : null,
        nickname: input.nickname ? String(input.nickname).trim() : null,
        avatarUrl: input.avatarUrl ? String(input.avatarUrl).trim() : null,
        lastLoginAt: new Date(),
        lastBindAt: new Date(),
      },
    });
  }

  async findUserByWechatBinding(appId: string, openId: string, platform = WechatBindingPlatform.MINIAPP) {
    const binding = await this.prisma.userWechatBinding.findUnique({
      where: {
        platform_appId_openId: {
          platform,
          appId,
          openId,
        },
      },
      include: {
        user: true,
      },
    });
    return binding?.user || null;
  }

  async findLatestWechatBinding(userId: number) {
    return this.prisma.userWechatBinding.findFirst({
      where: { userId, platform: WechatBindingPlatform.MINIAPP },
      orderBy: [{ lastLoginAt: 'desc' as const }, { updatedAt: 'desc' as const }],
    });
  }

  async addPoints(input: {
    userId: number;
    points: number;
    bizType: MemberPointBizType;
    sourceType: string;
    sourceId?: number;
    remark?: string;
  }, tx?: PrismaTx) {
    const db = this.getDb(tx);
    const points = Math.max(0, Math.floor(Number(input.points || 0)));
    if (points <= 0) return null;

    await this.ensurePointAccount(input.userId, tx);
    const account = await db.memberPointAccount.update({
      where: { userId: input.userId },
      data: {
        availablePoints: { increment: points },
        totalEarnedPoints: { increment: points },
      },
    });

    return db.memberPointTransaction.create({
      data: {
        userId: input.userId,
        direction: MemberPointDirection.IN,
        bizType: input.bizType,
        points,
        balanceAfter: Number(account.availablePoints),
        sourceType: String(input.sourceType || 'UNKNOWN').trim().slice(0, 32),
        sourceId: input.sourceId ?? null,
        remark: input.remark ? String(input.remark).slice(0, 255) : null,
      },
    });
  }

  async adjustPoints(input: {
    userId: number;
    points: number;
    remark?: string;
  }) {
    const points = Math.trunc(Number(input.points || 0));
    if (!points) throw new BadRequestException('积分调整值不能为 0');

    return this.prisma.$transaction(async (tx) => {
      await this.ensureUserAssets(input.userId, tx as any);
      if (points > 0) {
        return this.addPoints({
          userId: input.userId,
          points,
          bizType: MemberPointBizType.ADMIN_ADJUST,
          sourceType: 'ADMIN_ADJUST',
          remark: input.remark || '后台人工调整积分',
        }, tx as any);
      }

      const account = await tx.memberPointAccount.findUnique({ where: { userId: input.userId } });
      const spend = Math.abs(points);
      if (!account || Number(account.availablePoints) < spend) {
        throw new BadRequestException('积分不足，无法扣减');
      }

      const updated = await tx.memberPointAccount.update({
        where: { userId: input.userId },
        data: {
          availablePoints: { decrement: spend },
          totalSpentPoints: { increment: spend },
        },
      });

      return tx.memberPointTransaction.create({
        data: {
          userId: input.userId,
          direction: MemberPointDirection.OUT,
          bizType: MemberPointBizType.ADMIN_ADJUST,
          points: spend,
          balanceAfter: Number(updated.availablePoints),
          sourceType: 'ADMIN_ADJUST',
          remark: input.remark || '后台人工扣减积分',
        },
      });
    });
  }

  async listPointTransactions(userId: number, query: { page?: number; limit?: number }) {
    const page = Math.max(1, Number(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit ?? 20)));
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.memberPointTransaction.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' as const },
        skip,
        take: limit,
      }),
      this.prisma.memberPointTransaction.count({ where: { userId } }),
    ]);

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async listRechargePlans(enabledOnly = false) {
    const now = new Date();
    return this.prisma.memberRechargePlan.findMany({
      where: enabledOnly
        ? {
            enabled: true,
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] },
            ],
          }
        : undefined,
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
  }

  async listRechargeOrders(query: {
    page?: number;
    limit?: number;
    keyword?: string;
    status?: string;
    channel?: string;
    startAt?: string;
    endAt?: string;
    userId?: number;
  } = {}) {
    const page = Math.max(1, Number(query?.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query?.limit || 20)));
    const where: Prisma.MemberRechargeOrderWhereInput = {};
    const keyword = String(query?.keyword || '').trim();
    if (keyword) {
      where.OR = [
        { rechargeNo: { contains: keyword } },
        { transactionId: { contains: keyword } },
        { remark: { contains: keyword } },
        { user: { is: { name: { contains: keyword } } } },
        { user: { is: { phone: { contains: keyword } } } },
        { user: { is: { memberProfile: { is: { memberCode: { contains: keyword } } } } } },
      ];
    }
    if (query?.status) where.status = String(query.status).toUpperCase() as any;
    if (query?.channel) where.channel = String(query.channel).toUpperCase();
    if (Number(query?.userId || 0) > 0) where.userId = Number(query.userId);
    const createdAt: Prisma.DateTimeFilter = {};
    if (query?.startAt) createdAt.gte = new Date(query.startAt);
    if (query?.endAt) createdAt.lte = new Date(query.endAt);
    if (createdAt.gte || createdAt.lte) where.createdAt = createdAt;

    const [data, total] = await this.prisma.$transaction([
      this.prisma.memberRechargeOrder.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              phone: true,
              memberProfile: { select: { memberCode: true } },
              walletAccount: { select: { availableBalance: true } },
            },
          },
          plan: { select: { id: true, title: true } },
          refunds: { where: { status: 'SUCCESS' }, select: { id: true, refundNo: true, actualRefundAmount: true, createdAt: true } },
        },
      }),
      this.prisma.memberRechargeOrder.count({ where }),
    ]);

    return { data, total, page, limit };
  }

  async listLevelConfigs(options: { reviewMode?: boolean; structured?: boolean } = {}) {
    await this.ensureDefaultLevelConfigs();
    if (options.structured) {
      return this.memberBenefitsService.listLevelBenefits({
        enabledOnly: false,
        reviewMode: !!options.reviewMode,
      });
    }
    const configs = await this.prisma.memberLevelConfig.findMany({
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    return configs.map((item) => this.toLevelView(item));
  }

  async createLevelConfig(data: any) {
    await this.ensureDefaultLevelConfigs();
    const code = this.normalizeLevelCode(data?.code);
    if (!code) throw new BadRequestException('等级编码不能为空');
    const exists = await this.prisma.memberLevelConfig.findUnique({ where: { code } });
    if (exists) throw new BadRequestException('等级编码已存在');

    const created = await this.prisma.memberLevelConfig.create({
      data: {
        code,
        name: String(data?.name || code).trim().slice(0, 64),
        sortOrder: Math.floor(Number(data?.sortOrder ?? 100)),
        minRechargeAmount: this.round2(Number(data?.minRechargeAmount || 0)),
        minAnnualContribution: Math.max(0, Math.floor(Number(data?.minAnnualContribution || 0))),
        benefits: this.normalizeBenefits(data?.benefits),
        description: data?.description ? String(data.description).trim().slice(0, 255) : null,
        enabled: data?.enabled !== false,
        isDefault: !!data?.isDefault,
      },
    });

    if (created.isDefault) {
      await this.prisma.memberLevelConfig.updateMany({
        where: { id: { not: created.id }, isDefault: true },
        data: { isDefault: false },
      });
    }

    return this.toLevelView(created);
  }

  private async assertLevelThresholdAdjustable(levelId: number, nextThresholdRecharge: number) {
    const current = await this.prisma.memberLevelConfig.findUnique({ where: { id: levelId } });
    if (!current) throw new NotFoundException('会员等级不存在');

    const higherLevels = await this.prisma.memberLevelConfig.findMany({
      where: {
        enabled: true,
        sortOrder: { gt: current.sortOrder },
      },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    const nextLevel = higherLevels[0];
    if (!nextLevel) return;

    const matchedCount = await this.prisma.memberProfile.count({
      where: {
        levelCode: current.code,
        totalRechargeAmount: { gte: nextThresholdRecharge } as any,
      },
    });
    if (matchedCount > 0) {
      throw new BadRequestException('当前等级下存在已达标可升级会员，暂不可调整该等级门槛');
    }
  }

  async updateLevelConfig(id: number, data: any) {
    await this.ensureDefaultLevelConfigs();
    const current = await this.prisma.memberLevelConfig.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('会员等级不存在');

    const nextRecharge = data?.minRechargeAmount !== undefined ? this.round2(Number(data.minRechargeAmount || 0)) : this.toAmount(current.minRechargeAmount);
    const nextContribution = data?.minAnnualContribution !== undefined ? Math.max(0, Math.floor(Number(data.minAnnualContribution || 0))) : Number(current.minAnnualContribution || 0);

    const updated = await this.prisma.memberLevelConfig.update({
      where: { id },
      data: {
        code: data?.code !== undefined ? this.normalizeLevelCode(data.code) : undefined,
        name: data?.name !== undefined ? String(data.name || '').trim().slice(0, 64) : undefined,
        sortOrder: data?.sortOrder !== undefined ? Math.floor(Number(data.sortOrder || 100)) : undefined,
        minRechargeAmount: data?.minRechargeAmount !== undefined ? nextRecharge : undefined,
        minAnnualContribution: data?.minAnnualContribution !== undefined ? nextContribution : undefined,
        benefits: data?.benefits !== undefined ? this.normalizeBenefits(data.benefits) : undefined,
        description: data?.description !== undefined ? (data.description ? String(data.description).trim().slice(0, 255) : null) : undefined,
        enabled: data?.enabled !== undefined ? !!data.enabled : undefined,
        isDefault: data?.isDefault !== undefined ? !!data.isDefault : undefined,
      },
    });

    if (updated.isDefault) {
      await this.prisma.memberLevelConfig.updateMany({
        where: { id: { not: updated.id }, isDefault: true },
        data: { isDefault: false },
      });
    }

    return this.toLevelView(updated);
  }

  async deleteLevelConfig(id: number) {
    await this.ensureDefaultLevelConfigs();
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.memberLevelConfig.findUnique({ where: { id } });
      if (!current) throw new NotFoundException('会员等级不存在');
      if (current.isDefault) throw new BadRequestException('默认会员等级不允许删除，请先设置其他默认等级');

      const [currentLevelUsers, manualLevelUsers] = await Promise.all([
        tx.memberProfile.count({ where: { levelCode: current.code } }),
        tx.memberProfile.count({ where: { manualLevelCode: current.code } }),
      ]);
      if (currentLevelUsers > 0 || manualLevelUsers > 0) {
        throw new BadRequestException(
          `该等级已关联会员，无法删除（当前等级 ${currentLevelUsers} 人，手动指定 ${manualLevelUsers} 人）`,
        );
      }

      await tx.memberLevelConfig.delete({ where: { id: current.id } });
      return { success: true, id: current.id, code: current.code };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async refreshMemberLevels() {
    await this.ensureDefaultLevelConfigs();
    return { success: true, count: 0, message: '会员等级已改为后台人工管理，不再按累计储值自动刷新' };
  }

  async createRechargePlan(data: any) {
    const amount = this.round2(Number(data?.amount || 0));
    if (amount <= 0) throw new BadRequestException('充值金额必须大于 0');
    const couponBenefits = this.normalizeRechargeCouponBenefits(data?.couponBenefits);
    const effectiveFrom = this.normalizeOptionalDate(data?.effectiveFrom);
    const effectiveTo = this.normalizeOptionalDate(data?.effectiveTo);
    this.assertRechargePlanPeriod(effectiveFrom, effectiveTo);
    return this.prisma.memberRechargePlan.create({
      data: {
        title: String(data?.title || `充${amount}元`).trim().slice(0, 64),
        amount,
        bonusAmount: this.round2(Number(data?.bonusAmount || 0)),
        giftPoints: 0,
        giftGrowthValue: Math.max(0, Math.floor(Number(data?.giftGrowthValue || 0))),
        couponBenefits: couponBenefits.length ? (couponBenefits as any) : null,
        couponText: data?.couponText ? String(data.couponText).trim().slice(0, 120) : null,
        badgeText: data?.badgeText ? String(data.badgeText).trim().slice(0, 32) : null,
        sortOrder: Math.floor(Number(data?.sortOrder ?? 100)),
        enabled: data?.enabled !== false,
        effectiveFrom,
        effectiveTo,
      },
    });
  }

  async updateRechargePlan(id: number, data: any) {
    const exists = await this.prisma.memberRechargePlan.findUnique({ where: { id } });
    if (!exists) throw new NotFoundException('充值方案不存在');
    const couponBenefits = data?.couponBenefits !== undefined
      ? this.normalizeRechargeCouponBenefits(data?.couponBenefits)
      : undefined;
    const effectiveFrom = data?.effectiveFrom !== undefined ? this.normalizeOptionalDate(data.effectiveFrom) : (exists as any).effectiveFrom;
    const effectiveTo = data?.effectiveTo !== undefined ? this.normalizeOptionalDate(data.effectiveTo) : (exists as any).effectiveTo;
    this.assertRechargePlanPeriod(effectiveFrom, effectiveTo);
    return this.prisma.memberRechargePlan.update({
      where: { id },
      data: {
        title: data?.title !== undefined ? String(data.title || '').trim().slice(0, 64) : undefined,
        amount: data?.amount !== undefined ? this.round2(Number(data.amount || 0)) : undefined,
        bonusAmount: data?.bonusAmount !== undefined ? this.round2(Number(data.bonusAmount || 0)) : undefined,
        giftPoints: data?.giftPoints !== undefined ? Math.max(0, Math.floor(Number(data.giftPoints || 0))) : undefined,
        giftGrowthValue: data?.giftGrowthValue !== undefined ? Math.max(0, Math.floor(Number(data.giftGrowthValue || 0))) : undefined,
        couponBenefits: couponBenefits !== undefined ? (couponBenefits.length ? (couponBenefits as any) : null) : undefined,
        couponText: data?.couponText !== undefined ? (data.couponText ? String(data.couponText).trim().slice(0, 120) : null) : undefined,
        badgeText: data?.badgeText !== undefined ? (data.badgeText ? String(data.badgeText).trim().slice(0, 32) : null) : undefined,
        sortOrder: data?.sortOrder !== undefined ? Math.floor(Number(data.sortOrder || 100)) : undefined,
        enabled: data?.enabled !== undefined ? !!data.enabled : undefined,
        effectiveFrom: data?.effectiveFrom !== undefined ? effectiveFrom : undefined,
        effectiveTo: data?.effectiveTo !== undefined ? effectiveTo : undefined,
      },
    });
  }

  private buildRechargeNo(userId: number) {
    const stamp = Date.now();
    return `RC${userId}${stamp}`;
  }

  async createRechargeOrder(userId: number, body: { planId?: number; amount?: number; payerOpenid?: string }) {
    await this.ensureUserAssets(userId);

    let plan: any = null;
    if (body?.planId) {
      plan = await this.prisma.memberRechargePlan.findUnique({ where: { id: Number(body.planId) } });
      this.assertRechargePlanUsable(plan);
    }

    const amount = this.round2(plan ? this.toAmount(plan.amount) : Number(body?.amount || 0));
    if (amount <= 0) throw new BadRequestException('充值金额必须大于 0');

    const bonusAmount = this.round2(plan ? this.toAmount(plan.bonusAmount) : 0);
    const giftPoints = Math.max(0, plan ? Number(plan.giftPoints || 0) : 0);
    const giftGrowthValue = Math.max(0, plan ? Number((plan as any).giftGrowthValue || 0) : 0);
    const couponBenefits = plan ? this.normalizeRechargeCouponBenefits((plan as any).couponBenefits) : [];
    const grantedAmount = this.round2(amount + bonusAmount);

    return this.prisma.memberRechargeOrder.create({
      data: {
        rechargeNo: this.buildRechargeNo(userId),
        userId,
        planId: plan?.id ?? null,
        amount,
        bonusAmount,
        grantedAmount,
        giftPoints,
        giftGrowthValue,
        couponBenefits: couponBenefits.length ? (couponBenefits as any) : null,
        payAmount: amount,
        payerOpenid: body?.payerOpenid ? String(body.payerOpenid).trim() : null,
      },
    });
  }

  async createRechargePrepay(userId: number, rechargeOrderId: number, body: { payerOpenid?: string; notifyUrl?: string; testMode?: boolean }) {
    const order = await this.prisma.memberRechargeOrder.findFirst({
      where: { id: rechargeOrderId, userId },
    });
    if (!order) throw new NotFoundException('充值订单不存在');
    if (order.status === 'SUCCESS') throw new BadRequestException('充值订单已支付');

    const payerOpenid = String(body?.payerOpenid || order.payerOpenid || '').trim();
    if (!payerOpenid) throw new BadRequestException('缺少 payerOpenid');

    const prepay = await this.wechatPayService.createJsapiPrepay({
      orderNo: order.rechargeNo,
      description: `会员充值${this.toAmount(order.payAmount).toFixed(2)}元`,
      totalFeeFen: Math.max(1, Math.round(this.toAmount(order.payAmount) * 100)),
      payerOpenid,
      notifyUrl: body?.notifyUrl ? String(body.notifyUrl).trim() : undefined,
      useTestAmount: Boolean(body?.testMode) && await this.canUseMiniPaymentTestMode(userId),
    });

    await this.prisma.memberRechargeOrder.update({
      where: { id: order.id },
      data: {
        payerOpenid,
        prepayId: String(prepay?.params?.package || '').replace(/^prepay_id=/, ''),
      },
    });

    return {
      rechargeOrderId: order.id,
      rechargeNo: order.rechargeNo,
      ...prepay,
    };
  }

  async settleRechargeSuccess(rechargeNo: string, payload: {
    transactionId?: string;
    payerOpenid?: string;
    notifyRaw?: any;
  }, internal?: {tx: Prisma.TransactionClient; receivedAt: Date; remark: string}) {
    const order = await (internal?.tx ?? this.prisma).memberRechargeOrder.findUnique({
      where: { rechargeNo },
    });
    if (!order) throw new NotFoundException('充值订单不存在');
    if (order.status === 'SUCCESS') return order;

    // 支付通知可能跨日到达，归属支付成功日而非回调处理日；人工充值使用操作时间。
    const notifiedTime = order.channel !== 'MANUAL' && typeof payload.notifyRaw?.success_time === 'string'
      ? new Date(payload.notifyRaw.success_time) : null;
    const paidAt = internal?.receivedAt ?? (notifiedTime && Number.isFinite(notifiedTime.getTime()) ? notifiedTime : new Date());

    const settle = async (tx: Prisma.TransactionClient) => {
      await this.ensureUserAssets(order.userId, tx as any);

      const settled = await tx.memberRechargeOrder.update({
        where: { id: order.id },
        data: {
          status: 'SUCCESS',
          paidAt,
          transactionId: payload.transactionId ? String(payload.transactionId).trim() : null,
          payerOpenid: payload.payerOpenid ? String(payload.payerOpenid).trim() : order.payerOpenid,
          notifyRaw: payload.notifyRaw ?? undefined,
        },
      });

      const walletSourceId = Number(order.id);
      await this.walletService.creditAvailableBalance({
        userId: order.userId,
        amount: this.toAmount(order.payAmount),
        bizType: 'MEMBER_RECHARGE' as any,
        sourceType: 'MEMBER_RECHARGE_ORDER',
        sourceId: walletSourceId * 10 + 1,
        remark: internal?.remark ?? `会员充值本金 ${this.toAmount(order.payAmount).toFixed(2)} 元`,
      }, tx as any);

      if (this.toAmount(order.bonusAmount) > 0) {
        await this.walletService.creditAvailableBalance({
          userId: order.userId,
          amount: this.toAmount(order.bonusAmount),
          bizType: 'MEMBER_RECHARGE_BONUS' as any,
          sourceType: 'MEMBER_RECHARGE_ORDER',
          sourceId: walletSourceId * 10 + 2,
          remark: `会员充值赠送 ${this.toAmount(order.bonusAmount).toFixed(2)} 元`,
        }, tx as any);
      }

      await tx.memberBalanceLot.upsert({
        where: { rechargeOrderId: order.id },
        create: {
          userId: order.userId,
          rechargeOrderId: order.id,
          sourceType: 'RECHARGE',
          principalInitial: this.toAmount(order.payAmount),
          principalRemaining: this.toAmount(order.payAmount),
          bonusInitial: this.toAmount(order.bonusAmount),
          bonusRemaining: this.toAmount(order.bonusAmount),
        },
        update: {},
      });

      const profile = await tx.memberProfile.findUnique({ where: { userId: order.userId } });
      const levelBeforeCode = String(profile?.levelCode || 'V0');
      const totalRechargeAmount = this.round2(this.toAmount(profile?.totalRechargeAmount) + this.toAmount(order.payAmount));
      const annualContribution = Number(profile?.annualContribution || 0);
      await tx.memberProfile.update({
        where: { userId: order.userId },
        data: {
          totalRechargeAmount,
          annualContribution,
          lastRechargeAt: new Date(),
        },
      });
      await tx.memberRechargeOrder.update({
        where: { id: order.id },
        data: { levelBeforeCode, levelAfterCode: levelBeforeCode },
      });

      if (Number(order.giftPoints || 0) > 0) {
        await this.addPoints({
          userId: order.userId,
          points: Number(order.giftPoints || 0),
          bizType: MemberPointBizType.RECHARGE_GIFT,
          sourceType: 'MEMBER_RECHARGE_ORDER',
          sourceId: order.id,
          remark: `历史充值方案赠送积分 ${order.giftPoints}`,
        }, tx as any);
      }

      const couponBenefits = this.normalizeRechargeCouponBenefits((order as any)?.couponBenefits);
      if (couponBenefits.length) {
        await this.grantRechargeCouponBenefits({
          userId: Number(order.userId),
          sourceId: Number(order.id),
          couponBenefits,
        }, tx as any);
      }

      return settled;
    };
    return internal ? settle(internal.tx) : this.prisma.$transaction(settle);
  }


  // The customer already paid in the original SQB transaction. No new payment request or promotional bonus.
  async creditSqbBalanceTx(tx: Prisma.TransactionClient, input: {
    userId: number; operatorId: number; cents: number; lineKey: string; receivedAt: Date; reference: string; remark: string;
  }) {
    const {userId, operatorId, cents, lineKey, receivedAt, reference, remark} = input;
    if (!Number.isSafeInteger(cents) || cents <= 0) throw new BadRequestException('客户多付金额无效');
    const amount = cents / 100;
    const rechargeNo = 'RC-SQB-' + lineKey.slice(0, 48);
    await tx.memberRechargeOrder.create({
      data: { rechargeNo, userId, amount, payAmount: amount, grantedAmount: amount, channel: 'MANUAL', operatorId, remark },
    });
    return this.settleRechargeSuccess(rechargeNo, {
      notifyRaw: {channel: 'MANUAL', sqbBalanceKey: lineKey, reference, operatorId},
    }, {tx, receivedAt, remark});
  }

  async manualRecharge(input: {
    userId: number;
    planId?: number;
    amount?: number;
    bonusAmount?: number;
    giftPoints?: number;
    giftGrowthValue?: number;
    couponBenefits?: Array<{ templateId: number; count: number }>;
    remark?: string;
  }, operatorId?: number) {
    const userId = Number(input?.userId || 0);
    if (!userId) throw new BadRequestException('userId 必填');
    await this.ensureUserAssets(userId);

    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, phone: true } });
    if (!user) throw new NotFoundException('会员不存在');

    let plan: any = null;
    if (input?.planId) {
      plan = await this.prisma.memberRechargePlan.findUnique({ where: { id: Number(input.planId) } });
      this.assertRechargePlanUsable(plan);
    }

    const amount = this.round2(input?.amount !== undefined ? Number(input.amount) : this.toAmount(plan?.amount));
    if (amount <= 0) throw new BadRequestException('充值金额必须大于 0');

    const bonusAmount = this.round2(input?.bonusAmount !== undefined ? Number(input.bonusAmount) : this.toAmount(plan?.bonusAmount));
    const giftPoints = Math.max(0, Math.floor(input?.giftPoints !== undefined ? Number(input.giftPoints) : Number(plan?.giftPoints || 0)));
    const giftGrowthValue = Math.max(0, Math.floor(input?.giftGrowthValue !== undefined ? Number(input.giftGrowthValue) : Number((plan as any)?.giftGrowthValue || 0)));
    const couponBenefits = this.normalizeRechargeCouponBenefits(
      input?.couponBenefits !== undefined ? input.couponBenefits : (plan as any)?.couponBenefits,
    );

    const created = await this.prisma.memberRechargeOrder.create({
      data: {
        rechargeNo: this.buildRechargeNo(userId),
        userId,
        planId: plan?.id ?? null,
        amount,
        bonusAmount,
        grantedAmount: this.round2(amount + bonusAmount),
        giftPoints,
        giftGrowthValue,
        couponBenefits: couponBenefits.length ? (couponBenefits as any) : null,
        payAmount: amount,
        channel: 'MANUAL',
        operatorId: operatorId ? Number(operatorId) : null,
        remark: input?.remark ? String(input.remark).trim().slice(0, 255) : null,
      },
    });

    try {
      await this.settleRechargeSuccess(created.rechargeNo, {
        notifyRaw: {
          channel: 'MANUAL',
          operatorId: operatorId ? Number(operatorId) : null,
          remark: input?.remark ? String(input.remark).trim().slice(0, 255) : null,
        },
      });
    } catch (error) {
      await this.prisma.memberRechargeOrder.update({
        where: { id: Number(created.id) },
        data: {
          status: 'FAILED' as any,
          notifyRaw: {
            channel: 'MANUAL',
            operatorId: operatorId ? Number(operatorId) : null,
            remark: input?.remark ? String(input.remark).trim().slice(0, 255) : null,
            errorMessage: error instanceof Error ? error.message : String(error || 'manual recharge failed'),
          } as any,
        },
      });
      throw error;
    }

    return this.prisma.memberRechargeOrder.findUnique({ where: { id: created.id } });
  }

  private buildRechargeRefundNo(orderId: number) {
    return `MRF${orderId}${Date.now()}`;
  }

  async previewRechargeRefund(orderId: number) {
    const order = await this.prisma.memberRechargeOrder.findUnique({
      where: { id: orderId },
      include: {
        balanceLot: true,
        refunds: { where: { status: 'SUCCESS' } },
        user: { select: { id: true, name: true, phone: true, memberProfile: true, walletAccount: true } },
      },
    });
    if (!order) throw new NotFoundException('充值订单不存在');
    if (order.status !== 'SUCCESS') throw new BadRequestException('仅成功充值订单可以退款');
    if (order.refunds?.length) throw new BadRequestException('该充值订单已经退款');
    if (!order.balanceLot) throw new BadRequestException('该充值尚未建立资金批次，请先执行历史资金预核算修复');
    const principalRemaining = this.round2(this.toAmount(order.balanceLot.principalRemaining));
    const bonusRemaining = this.round2(this.toAmount(order.balanceLot.bonusRemaining));
    const consumedPrincipal = this.round2(Math.max(0, this.toAmount(order.balanceLot.principalInitial) - principalRemaining));
    const usedBenefitAggregate: any = await (this.prisma as any).memberBenefitUsage.aggregate({
      where: {
        status: 'CONFIRMED',
        grant: { sourceId: order.id, sourceType: 'LEVEL_UPGRADE' },
      },
      _sum: { deductedValue: true },
    });
    const rechargeCoupons: any[] = await (this.prisma as any).userCoupon.findMany({
      where: { userId: order.userId, sourceType: 'MEMBER_RECHARGE_ORDER', sourceId: order.id },
      include: { order: { select: { couponDiscountAmount: true } } },
    });
    const usedCouponValue = this.round2(rechargeCoupons
      .filter((item: any) => item.status === 'USED')
      .reduce((sum: number, item: any) => sum + this.toAmount(item?.order?.couponDiscountAmount), 0));
    const usedBenefitValue = this.round2(this.toAmount(usedBenefitAggregate?._sum?.deductedValue) + usedCouponValue);
    const refundablePrincipal = this.round2(Math.max(0, principalRemaining - usedBenefitValue));
    const serviceFeeRate = 0.3;
    const serviceFeeAmount = this.round2(refundablePrincipal * serviceFeeRate);
    const actualRefundAmount = this.round2(Math.max(0, refundablePrincipal - serviceFeeAmount));
    const currentLevelCode = String(order.user?.memberProfile?.levelCode || 'V0');
    const suggestedLevelCode = String(order.levelBeforeCode || currentLevelCode);
    const walletAvailable = this.round2(this.toAmount(order.user?.walletAccount?.availableBalance));
    const walletRecoveryAmount = this.round2(principalRemaining + bonusRemaining);
    return {
      orderId: order.id,
      rechargeNo: order.rechargeNo,
      userId: order.userId,
      userName: order.user?.name || order.user?.phone || `#${order.userId}`,
      originalPrincipal: this.round2(this.toAmount(order.payAmount)),
      originalBonus: this.round2(this.toAmount(order.bonusAmount)),
      consumedPrincipal,
      principalRemaining,
      recoveredBonus: bonusRemaining,
      usedBenefitValue,
      usedCouponValue,
      unusedCouponCount: rechargeCoupons.filter((item: any) => item.status === 'UNUSED').length,
      refundablePrincipal,
      serviceFeeRate,
      serviceFeeAmount,
      actualRefundAmount,
      walletAvailable,
      walletRecoveryAmount,
      canRefund: walletAvailable >= walletRecoveryAmount,
      levelBeforeRefund: currentLevelCode,
      suggestedLevelCode,
      rechargeLevelBeforeCode: order.levelBeforeCode,
      rechargeLevelAfterCode: order.levelAfterCode,
    };
  }

  async refundRecharge(orderId: number, input: { levelAfterRefund: string; remark: string }, operatorId?: number) {
    const preview = await this.previewRechargeRefund(orderId);
    const targetLevelCode = this.normalizeLevelCode(input?.levelAfterRefund);
    const remark = String(input?.remark || '').trim().slice(0, 255);
    if (!targetLevelCode) throw new BadRequestException('请选择退款后的会员等级');
    if (!remark) throw new BadRequestException('请填写退款原因');
    if (!preview.canRefund) throw new BadRequestException('当前会员余额不足以收回本次充值的剩余本金和赠送金');
    const target = await this.prisma.memberLevelConfig.findUnique({ where: { code: targetLevelCode } });
    if (!target || !target.enabled) throw new BadRequestException('退款后的会员等级不存在或未启用');
    return this.prisma.$transaction(async (tx: any) => {
      const order = await tx.memberRechargeOrder.findUnique({
        where: { id: orderId },
        include: { balanceLot: true, refunds: { where: { status: 'SUCCESS' } } },
      });
      if (!order?.balanceLot || order.refunds?.length) throw new BadRequestException('充值订单状态已变化，请刷新后重试');
      const profile = await tx.memberProfile.findUnique({ where: { userId: order.userId } });
      const account = await tx.walletAccount.findUnique({ where: { userId: order.userId } });
      const recoveryAmount = this.round2(this.toAmount(order.balanceLot.principalRemaining) + this.toAmount(order.balanceLot.bonusRemaining));
      if (this.toAmount(account?.availableBalance) < recoveryAmount) throw new BadRequestException('当前会员余额不足，无法执行退款');
      const refund = await tx.memberRechargeRefund.create({ data: {
        refundNo: this.buildRechargeRefundNo(orderId),
        rechargeOrderId: orderId,
        userId: order.userId,
        originalPrincipal: preview.originalPrincipal,
        consumedPrincipal: preview.consumedPrincipal,
        refundablePrincipal: preview.refundablePrincipal,
        recoveredBonus: preview.recoveredBonus,
        usedBenefitValue: preview.usedBenefitValue,
        serviceFeeRate: preview.serviceFeeRate,
        serviceFeeAmount: preview.serviceFeeAmount,
        actualRefundAmount: preview.actualRefundAmount,
        levelBeforeRefund: String(profile?.levelCode || 'V0'),
        levelAfterRefund: targetLevelCode,
        suggestedLevelCode: preview.suggestedLevelCode,
        operatorId: operatorId || null,
        remark,
      }});
      const accountAfter = await tx.walletAccount.update({
        where: { userId: order.userId },
        data: { availableBalance: { decrement: recoveryAmount } },
      });
      await tx.walletTransaction.create({ data: {
        userId: order.userId,
        direction: WalletDirection.OUT,
        bizType: WalletBizType.MEMBER_RECHARGE_REFUND,
        amount: recoveryAmount,
        status: WalletTxStatus.AVAILABLE,
        sourceType: 'MEMBER_RECHARGE_REFUND',
        sourceId: refund.id,
        availableAfter: this.round2(this.toAmount(accountAfter.availableBalance)),
        frozenAfter: this.round2(this.toAmount(accountAfter.frozenBalance)),
        remark: `会员充值退款：收回剩余本金¥${preview.principalRemaining.toFixed(2)}、赠送金¥${preview.recoveredBonus.toFixed(2)}；实际退款¥${preview.actualRefundAmount.toFixed(2)}`,
      }});
      await tx.memberBalanceLot.update({ where: { id: order.balanceLot.id }, data: {
        principalRemaining: 0,
        bonusRemaining: 0,
        status: 'REFUNDED',
      }});
      await tx.memberProfile.update({ where: { userId: order.userId }, data: {
        totalRechargeAmount: Math.max(0, this.round2(this.toAmount(profile?.totalRechargeAmount) - preview.refundablePrincipal)),
        levelCode: targetLevelCode,
        manualLevelCode: targetLevelCode,
        levelAdjustedAt: new Date(),
        levelAdjustRemark: `充值退款 ${refund.refundNo}：${remark}`,
      }});
      await tx.memberBenefitGrant.updateMany({
        where: { userId: order.userId, sourceType: 'LEVEL_UPGRADE', sourceId: orderId, status: 'ACTIVE' },
        data: { status: 'REVOKED' },
      });
      await tx.userCoupon.updateMany({
        where: { userId: order.userId, sourceType: 'MEMBER_RECHARGE_ORDER', sourceId: orderId, status: 'UNUSED' },
        data: { status: 'EXPIRED' },
      });
      await tx.memberLevelOperation.create({ data: {
        userId: order.userId,
        beforeLevelCode: String(profile?.levelCode || 'V0'),
        afterLevelCode: targetLevelCode,
        operationType: 'RECHARGE_REFUND',
        sourceType: 'MEMBER_RECHARGE_REFUND',
        sourceId: refund.id,
        operatorId: operatorId || null,
        remark,
      }});
      return refund;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  private buildHistoricalLotPlan(orders: any[], consumedInput: number) {
    let remainingConsumption = this.round2(Math.max(0, consumedInput));
    const rows = orders.map((order: any) => ({
      rechargeOrderId: Number(order.id),
      rechargeNo: String(order.rechargeNo),
      paidAt: order.paidAt || order.createdAt,
      principalInitial: this.round2(this.toAmount(order.payAmount)),
      principalRemaining: this.round2(this.toAmount(order.payAmount)),
      bonusInitial: this.round2(this.toAmount(order.bonusAmount)),
      bonusRemaining: this.round2(this.toAmount(order.bonusAmount)),
    }));
    for (const row of rows) {
      const used = Math.min(remainingConsumption, row.principalRemaining);
      row.principalRemaining = this.round2(row.principalRemaining - used);
      remainingConsumption = this.round2(remainingConsumption - used);
    }
    for (const row of rows) {
      const used = Math.min(remainingConsumption, row.bonusRemaining);
      row.bonusRemaining = this.round2(row.bonusRemaining - used);
      remainingConsumption = this.round2(remainingConsumption - used);
    }
    return { rows, unallocatedConsumption: remainingConsumption };
  }

  async previewHistoricalBalanceLots(userId: number) {
    const [orders, consumedAggregate]: any[] = await Promise.all([
      this.prisma.memberRechargeOrder.findMany({
        where: { userId, status: 'SUCCESS', balanceLot: { is: null } },
        orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.orderPayment.aggregate({
        where: {
          channel: 'BALANCE',
          status: 'SUCCESS',
          order: { customerUserId: userId, status: { not: 'REFUNDED' as any } },
        },
        _sum: { amount: true },
      }),
    ]);
    const totalConsumed = this.round2(this.toAmount(consumedAggregate?._sum?.amount));
    const plan = this.buildHistoricalLotPlan(orders, totalConsumed);
    return {
      userId,
      rechargeCount: orders.length,
      totalConsumed,
      ...plan,
      warning: '历史预核算仅依据成功会员充值和未退款余额支付订单重建；执行前请核对钱包流水。',
    };
  }

  async repairHistoricalBalanceLots(userId: number, operatorId?: number) {
    const preview = await this.previewHistoricalBalanceLots(userId);
    if (!preview.rows.length) return { success: true, createdCount: 0, preview };
    return this.prisma.$transaction(async (tx: any) => {
      let createdCount = 0;
      for (const row of preview.rows) {
        const exists = await tx.memberBalanceLot.findUnique({ where: { rechargeOrderId: row.rechargeOrderId } });
        if (exists) continue;
        await tx.memberBalanceLot.create({ data: {
          userId,
          rechargeOrderId: row.rechargeOrderId,
          sourceType: 'HISTORICAL_REPAIR',
          principalInitial: row.principalInitial,
          principalRemaining: row.principalRemaining,
          bonusInitial: row.bonusInitial,
          bonusRemaining: row.bonusRemaining,
          status: row.principalRemaining > 0 || row.bonusRemaining > 0 ? 'ACTIVE' : 'CONSUMED',
        }});
        createdCount += 1;
      }
      await tx.userLog.create({ data: {
        userId: operatorId || userId,
        action: 'REPAIR_MEMBER_BALANCE_LOTS',
        targetType: 'MEMBER_PROFILE',
        targetId: userId,
        newData: { memberUserId: userId, createdCount, totalConsumed: preview.totalConsumed, unallocatedConsumption: preview.unallocatedConsumption } as any,
        remark: '历史会员充值资金批次重建（本金优先、赠送金后消费）',
      }});
      return { success: true, createdCount, preview };
    });
  }

  async adjustGrowth(input: { userId: number; growthValue: number; remark?: string }) {
    const userId = Number(input?.userId || 0);
    const delta = Math.trunc(Number(input?.growthValue || 0));
    if (!userId) throw new BadRequestException('userId 必填');
    if (!delta) throw new BadRequestException('成长值调整值不能为 0');

    return this.prisma.$transaction(async (tx) => {
      await this.ensureUserAssets(userId, tx as any);
      const profile = await tx.memberProfile.findUnique({ where: { userId } });
      if (!profile) throw new NotFoundException('会员档案不存在');

      const nextAnnualContribution = Math.max(0, Number(profile.annualContribution || 0) + delta);
      const updated = await tx.memberProfile.update({
        where: { userId },
        data: {
          annualContribution: nextAnnualContribution,
        },
      });

      await tx.userLog.create({
        data: {
          userId,
          action: 'ADMIN_ADJUST_MEMBER_GROWTH',
          targetType: 'MEMBER_PROFILE',
          targetId: Number(updated.id),
          oldData: { annualContribution: Number(profile.annualContribution || 0), levelCode: String(profile.levelCode || 'NONE') } as any,
          newData: { annualContribution: nextAnnualContribution, levelCode: String(updated.levelCode || 'NONE'), delta } as any,
          remark: input?.remark ? String(input.remark).slice(0, 255) : (delta > 0 ? '后台人工增加成长值' : '后台人工扣减成长值'),
        },
      });

      return updated;
    });
  }

  async adjustMemberLevel(input: { userId: number; levelCode?: string | null; sourceRechargeOrderId?: number; remark?: string; confirmBenefitReset?: boolean }, operatorId?: number) {
    const userId = Number(input?.userId || 0);
    if (!userId) throw new BadRequestException('userId 必填');
    const requested = String(input?.levelCode || '').trim().toUpperCase();
    const remark = String(input?.remark || '').trim().slice(0, 255);
    if (!remark) throw new BadRequestException('请填写等级调整原因');
    if (input?.confirmBenefitReset !== true) {
      throw new BadRequestException('请先确认：会员权益将按目标等级重新发放，当前可用权益的核销数量将重置为0');
    }

    return this.prisma.$transaction(async (tx) => {
      await this.ensureUserAssets(userId, tx as any);
      const profile = await tx.memberProfile.findUnique({ where: { userId } });
      if (!profile) throw new NotFoundException('会员档案不存在');
      if (!requested || requested === 'AUTO') throw new BadRequestException('请选择明确的会员等级');
      const target = await tx.memberLevelConfig.findUnique({ where: { code: requested } });
      if (!target || !target.enabled) throw new BadRequestException('目标会员等级不存在或未启用');
      if (requested === 'V6' && this.toAmount(profile.totalConsumeAmount) < 60000) {
        throw new BadRequestException(`VIP6要求累计有效消费达到 ¥60000.00，当前为 ¥${this.toAmount(profile.totalConsumeAmount).toFixed(2)}`);
      }
      const nextCode = requested;
      const sourceRechargeOrderId = Number(input?.sourceRechargeOrderId || 0) || null;
      if (sourceRechargeOrderId) {
        const sourceOrder = await tx.memberRechargeOrder.findFirst({
          where: { id: sourceRechargeOrderId, userId, status: 'SUCCESS' },
        });
        if (!sourceOrder) throw new BadRequestException('关联充值订单不存在或不属于该会员');
      }
      const updated = await tx.memberProfile.update({
        where: { userId },
        data: {
          levelCode: nextCode,
          manualLevelCode: nextCode,
          levelAdjustedAt: new Date(),
          levelAdjustRemark: remark,
        },
      });
      await tx.userLog.create({
        data: {
          userId: operatorId || userId,
          action: 'ADMIN_ADJUST_MEMBER_LEVEL',
          targetType: 'MEMBER_PROFILE',
          targetId: Number(updated.id),
          oldData: { levelCode: profile.levelCode, manualLevelCode: profile.manualLevelCode } as any,
          newData: { levelCode: nextCode, manualLevelCode: nextCode, memberUserId: userId } as any,
          remark,
        },
      });
      const levelOperation = await tx.memberLevelOperation.create({
        data: {
          userId,
          beforeLevelCode: String(profile.levelCode || 'V0'),
          afterLevelCode: nextCode,
          operationType: 'ADMIN_ADJUST',
          sourceType: sourceRechargeOrderId ? 'MEMBER_RECHARGE_ORDER' : 'ADMIN',
          sourceId: sourceRechargeOrderId,
          operatorId: operatorId || null,
          remark,
        },
      });
      if (sourceRechargeOrderId) {
        await tx.memberRechargeOrder.update({
          where: { id: sourceRechargeOrderId },
          data: { levelAfterCode: nextCode },
        });
      }
      await this.memberBenefitsService.reissueForManualLevelChange({
        tx,
        userId,
        afterLevelCode: nextCode,
        sourceId: Number(levelOperation?.id || 0) || undefined,
      });
      return updated;
    });
  }

  async getMiniOverview(userId: number, options: { reviewMode?: boolean } = {}) {
    await this.ensureUserAssets(userId);

    const [user, wallet, profile, pointAccount, bindings, rechargePlans, levelConfigs] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          phone: true,
          name: true,
          avatar: true,
        },
      }),
      this.prisma.walletAccount.findUnique({ where: { userId } }),
      this.prisma.memberProfile.findUnique({ where: { userId } }),
      this.prisma.memberPointAccount.findUnique({ where: { userId } }),
      this.prisma.userWechatBinding.findMany({
        where: { userId },
        orderBy: [{ lastLoginAt: 'desc' as const }, { updatedAt: 'desc' as const }],
      }),
      this.listRechargePlans(true),
      this.listLevelConfigs({ structured: true, reviewMode: !!options.reviewMode }),
    ]);
    const currentLevel = levelConfigs.find((item: any) => item.code === profile?.levelCode) || null;
    const paymentTestAllowed = await this.canUseMiniPaymentTestMode(userId, { user, bindings });

    const memberBenefits = await this.memberBenefitsService.listUserBenefits(userId, { reviewMode: !!options.reviewMode });
    return {
      user: user || null,
      wallet: wallet || null,
      member: {
        ...(profile || {}),
        levelName: currentLevel?.name || profile?.levelCode || '普通会员',
        levelCode: profile?.levelCode || 'V0',
        rights: Array.isArray(currentLevel?.benefits)
          ? currentLevel.benefits.map((item: any) => typeof item === 'string' ? item : item?.name).filter(Boolean)
          : [],
      },
      points: pointAccount || null,
      wechat: {
        bindings,
        miniOpenid: bindings.find((item) => item.platform === WechatBindingPlatform.MINIAPP)?.openId || null,
        unionId: bindings.find((item) => !!item.unionId)?.unionId || null,
        nickname: bindings.find((item) => !!item.nickname)?.nickname || null,
        avatarUrl: bindings.find((item) => !!item.avatarUrl)?.avatarUrl || null,
      },
      rechargePlans: rechargePlans.map((plan) => ({
        ...plan,
        amount: this.toAmount(plan.amount),
        bonusAmount: this.toAmount(plan.bonusAmount),
        totalAmount: this.round2(this.toAmount(plan.amount) + this.toAmount(plan.bonusAmount)),
      })),
      paymentTest: {
        allowed: paymentTestAllowed,
        title: '测试支付 0.01 元',
        remark: '仅对白名单账号生效，开启后订单与充值将按 0.01 元发起真实微信支付',
      },
      memberLevels: levelConfigs,
      memberBenefits,
    };
  }

  async listMiniGameCategories() {
    const tree = await this.systemConfigService.getGoodsCategoryTree();
    return this.getTopLevelGameCategories(tree);
  }

  async listMiniGameCards(userId: number, options?: { projectId?: number }) {
    const orderContext = options?.projectId
      ? await this.resolveMiniOrderGameCategory(Number(options.projectId))
      : null;

    const [categories, cards, orderCount] = await Promise.all([
      this.listMiniGameCategories(),
      this.prisma.memberGameCard.findMany({
        where: { userId },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.order.count({
        where: { customerUserId: userId },
      }),
    ]);

    const normalizedCards = cards.map((item) => this.toMiniGameCardView(item));
    const filteredCards = orderContext
      ? normalizedCards.filter((item) => item.gameCategoryId === orderContext.gameCategoryId)
      : normalizedCards;
    const lockedCategory = orderContext
      ? categories.find((item) => item.id === orderContext.gameCategoryId) || {
          id: orderContext.gameCategoryId,
          name: '',
        }
      : null;

    return {
      categories,
      cards: filteredCards,
      rules: {
        maxCardsPerGame: 2,
        allowEdit: false,
        allowDelete: false,
      },
      isFirstOrder: orderCount <= 0,
      orderContext: orderContext
        ? {
            projectId: orderContext.projectId,
            projectName: orderContext.projectName,
            gameCategoryId: orderContext.gameCategoryId,
            gameCategoryName: this.normalizeGameCategoryName(lockedCategory?.name || ''),
            hasBoundCards: filteredCards.length > 0,
            createDirectly: filteredCards.length <= 0,
          }
        : null,
      createForm: this.buildMiniGameCardFormMeta(
        orderContext
          ? {
              lockedCategoryId: orderContext.gameCategoryId,
              lockedCategoryName: lockedCategory?.name || '',
              allowCategorySelect: false,
            }
          : {
              allowCategorySelect: true,
            },
      ),
    };
  }

  async createMiniGameCard(userId: number, body: any) {
    const orderContext = body?.projectId ? await this.resolveMiniOrderGameCategory(Number(body.projectId)) : null;
    const gameCategoryId = orderContext?.gameCategoryId || this.normalizeGameCategoryId(body?.gameCategoryId);
    const gameUniqueId = this.normalizeGameUniqueId(body?.gameUniqueId);
    const gameNickname = this.normalizeGameNickname(body?.gameNickname);
    const requestedPrimary = Boolean(body?.isPrimary);

    if (!gameCategoryId) throw new BadRequestException('请选择所属游戏');
    if (!gameUniqueId) throw new BadRequestException('请输入游戏数字ID');
    if (!this.isGameNumericId(gameUniqueId)) throw new BadRequestException('请填写正确的游戏数字ID');
    if (!gameNickname) throw new BadRequestException('请输入游戏昵称');

    const categories = await this.listMiniGameCategories();
    const category = categories.find((item) => item.id === gameCategoryId);
    if (!category) {
      throw new BadRequestException('所属游戏无效，仅支持一级游戏分类');
    }

    const existingGlobal = await this.prisma.memberGameCard.findFirst({
      where: {
        gameCategoryId,
        gameUniqueId,
      },
      select: {
        id: true,
        userId: true,
      },
    });
    if (existingGlobal) {
      throw new BadRequestException(
        Number(existingGlobal.userId) === Number(userId)
          ? '该游戏数字ID已绑定到你的游戏名片'
          : '该游戏数字ID已被其他会员绑定',
      );
    }

    const existingNickname = await this.prisma.memberGameCard.findFirst({
      where: { gameCategoryId, gameNickname },
      select: { id: true, userId: true },
    });
    if (existingNickname) {
      throw new BadRequestException(
        Number(existingNickname.userId) === Number(userId)
          ? '该游戏昵称已绑定到你的游戏名片'
          : '该游戏昵称已被其他会员绑定',
      );
    }

    const [sameGameCount, hasPrimary] = await Promise.all([
      this.prisma.memberGameCard.count({
        where: { userId, gameCategoryId },
      }),
      this.prisma.memberGameCard.count({
        where: { userId, isPrimary: true },
      }),
    ]);

    if (sameGameCount >= 2) {
      throw new BadRequestException('每款游戏最多仅可添加 2 张游戏名片');
    }

    const shouldSetPrimary = requestedPrimary || hasPrimary <= 0;

    const created = await this.prisma.$transaction(async (tx) => {
      if (shouldSetPrimary) {
        await tx.memberGameCard.updateMany({
          where: { userId, isPrimary: true },
          data: { isPrimary: false },
        });
      }

      const created = await tx.memberGameCard.create({
        data: {
          userId,
          gameCategoryId,
          gameCategoryName: category.name,
          gameUniqueId,
          gameNickname: gameNickname || null,
          isPrimary: shouldSetPrimary,
        },
      });

      return this.toMiniGameCardView(created);
    });
    await this.linkMemberOrdersByGameCards(userId);
    return created;
  }

  async linkMemberOrdersByGameCards(userId: number) {
    const normalizedUserId = Number(userId || 0);
    if (!normalizedUserId) return { linkedCount: 0 };
    const cards = await this.prisma.memberGameCard.findMany({
      where: { userId: normalizedUserId },
      select: { gameCategoryId: true, gameUniqueId: true, gameNickname: true },
    });
    let linkedCount = 0;
    for (const card of cards) {
      const identifiers = [
        this.normalizeGameUniqueId(card.gameUniqueId),
        this.normalizeGameNickname(card.gameNickname),
      ].filter(Boolean);
      if (!identifiers.length) continue;
      const projects = await this.prisma.gameProject.findMany({
        where: { gameType: this.normalizeGameCategoryId(card.gameCategoryId) },
        select: { id: true },
      });
      const projectIds = projects.map((item) => Number(item.id)).filter(Boolean);
      if (!projectIds.length) continue;
      const result = await this.prisma.order.updateMany({
        where: {
          customerUserId: null,
          projectId: { in: projectIds },
          OR: [
            { customerGameId: { in: identifiers } },
            { customerOriginalIdentifier: { in: identifiers } },
          ],
        },
        data: { customerUserId: normalizedUserId },
      });
      linkedCount += Number(result.count || 0);
    }
    const totalConsumeAmount = await this.recalculateMemberTotalConsume(normalizedUserId);
    return { linkedCount, totalConsumeAmount };
  }

  private async recalculateMemberTotalConsume(userIdInput: number) {
    const userId = Number(userIdInput || 0);
    if (!userId) return 0;
    const orders = await this.prisma.order.findMany({
      where: {
        customerUserId: userId,
        isGifted: false,
        OR: [{ isPaid: true }, { payStatus: 'SUCCESS' as any }],
      },
      select: {
        paidAmount: true,
        finalPayableAmount: true,
        receivableAmount: true,
        isTestPayment: true,
        refunds: {
          where: { status: { in: ['SUCCESS', 'MANUAL_REQUIRED'] } },
          select: { amount: true },
        },
      },
    });
    const totalConsumeAmount = this.round2(orders.reduce((sum, order: any) => {
      const paidAmount = Math.max(0, this.toAmount(order.paidAmount));
      const finalPayableAmount = Math.max(
        0,
        this.toAmount(order.finalPayableAmount ?? order.receivableAmount ?? paidAmount),
      );
      const paidBase = order.isTestPayment && finalPayableAmount > 0 ? finalPayableAmount : paidAmount;
      const refundedAmount = (order.refunds || []).reduce(
        (refundSum: number, refund: any) => refundSum + Math.max(0, this.toAmount(refund.amount)),
        0,
      );
      return sum + Math.max(0, this.round2(paidBase - refundedAmount));
    }, 0));
    await this.prisma.memberProfile.upsert({
      where: { userId },
      update: { totalConsumeAmount },
      create: {
        userId,
        memberCode: await this.generateMemberCode(),
        levelCode: 'V0',
        totalConsumeAmount,
      },
    });
    return totalConsumeAmount;
  }

  async listAdminGameCards(userId: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException('用户不存在');
    }
    return this.listMiniGameCards(userId);
  }

  async createAdminGameCard(userId: number, body: any) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException('用户不存在');
    }
    return this.createMiniGameCard(userId, body || {});
  }

  async setAdminGameCardPrimary(userId: number, cardId: number) {
    if (!userId || !cardId) throw new BadRequestException('参数非法');

    return this.prisma.$transaction(async (tx) => {
      const card = await tx.memberGameCard.findFirst({
        where: { id: cardId, userId },
      });
      if (!card) {
        throw new NotFoundException('游戏名片不存在');
      }

      await tx.memberGameCard.updateMany({
        where: { userId, isPrimary: true },
        data: { isPrimary: false },
      });

      const updated = await tx.memberGameCard.update({
        where: { id: cardId },
        data: { isPrimary: true },
      });

      return this.toMiniGameCardView(updated);
    });
  }

  async deleteAdminGameCard(userId: number, cardId: number) {
    if (!userId || !cardId) throw new BadRequestException('参数非法');

    return this.prisma.$transaction(async (tx) => {
      const card = await tx.memberGameCard.findFirst({
        where: { id: cardId, userId },
      });
      if (!card) {
        throw new NotFoundException('游戏名片不存在');
      }

      await tx.memberGameCard.delete({
        where: { id: cardId },
      });

      if (card.isPrimary) {
        const nextPrimary = await tx.memberGameCard.findFirst({
          where: { userId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        if (nextPrimary) {
          await tx.memberGameCard.update({
            where: { id: nextPrimary.id },
            data: { isPrimary: true },
          });
        }
      }

      return { success: true };
    });
  }

  async assertMiniGameCardForOrder(userId: number, projectId: number, customerGameId: any) {
    const normalizedProjectId = Number(projectId || 0);
    const gameUniqueId = this.normalizeGameUniqueId(customerGameId);
    if (!normalizedProjectId) throw new BadRequestException('projectId 必填');
    if (!gameUniqueId) throw new BadRequestException('请先选择游戏名片');

    const project = await this.prisma.gameProject.findUnique({
      where: { id: normalizedProjectId },
      select: {
        id: true,
        gameType: true,
        name: true,
      },
    });
    if (!project) throw new BadRequestException('项目不存在');

    const gameCategoryId = this.normalizeGameCategoryId(project.gameType);
    if (!gameCategoryId) {
      throw new BadRequestException('当前商品未配置所属游戏，暂时无法使用游戏名片下单');
    }

    const matched = await this.prisma.memberGameCard.findFirst({
      where: {
        userId,
        gameCategoryId,
        gameUniqueId,
      },
      select: {
        id: true,
        gameUniqueId: true,
      },
    });
    if (!matched) {
      throw new BadRequestException('当前订单请选择该游戏下已维护的游戏名片');
    }

    return matched.gameUniqueId;
  }

  async canUseMiniPaymentTestMode(
    userId: number,
    options?: {
      user?: { id?: number; phone?: string | null } | null;
      bindings?: Array<{ openId?: string | null; unionId?: string | null }> | null;
    },
  ) {
    const enabled = await this.systemConfigService.getBoolean(
      SystemConfigService.KEYS.WECHAT_PAY_TEST_ENABLED,
      false,
    );
    if (!enabled) return false;

    const whitelist = await this.getPaymentTestWhitelist();
    if (
      !whitelist.userIds.length &&
      !whitelist.phones.length &&
      !whitelist.openIds.length &&
      !whitelist.unionIds.length
    ) {
      return false;
    }

    const user = options?.user ?? await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, phone: true },
    });
    const bindings = options?.bindings ?? await this.prisma.userWechatBinding.findMany({
      where: { userId },
      select: { openId: true, unionId: true },
      orderBy: [{ lastLoginAt: 'desc' as const }, { updatedAt: 'desc' as const }],
    });

    const phone = String(user?.phone || '').trim();
    const openIds = new Set((Array.isArray(bindings) ? bindings : []).map((item) => String(item?.openId || '').trim()).filter(Boolean));
    const unionIds = new Set((Array.isArray(bindings) ? bindings : []).map((item) => String(item?.unionId || '').trim()).filter(Boolean));

    return (
      whitelist.userIds.includes(Number(user?.id || userId)) ||
      (phone ? whitelist.phones.includes(phone) : false) ||
      whitelist.openIds.some((item) => openIds.has(item)) ||
      whitelist.unionIds.some((item) => unionIds.has(item))
    );
  }

  async getAdminUserAssets(userId: number) {
    await this.ensureUserAssets(userId);
    const [profile, pointAccount, bindings] = await Promise.all([
      this.prisma.memberProfile.findUnique({ where: { userId } }),
      this.prisma.memberPointAccount.findUnique({ where: { userId } }),
      this.prisma.userWechatBinding.findMany({
        where: { userId },
        orderBy: [{ lastLoginAt: 'desc' as const }, { updatedAt: 'desc' as const }],
      }),
    ]);

    return {
      memberProfile: profile,
      memberPointAccount: pointAccount,
      wechatBindings: bindings,
    };
  }

  async exchangeWechatCode(code: string) {
    const appid = await this.systemConfigService.getString(
      SystemConfigService.KEYS.WECHAT_MINI_APPID,
      String(process.env.WECHAT_MINI_APPID || process.env.WECHAT_PAY_APPID || '').trim(),
    );
    const secret = await this.systemConfigService.getString(
      SystemConfigService.KEYS.WECHAT_MINI_APPSECRET,
      String(process.env.WECHAT_MINI_APPSECRET || '').trim(),
    );
    if (!appid || !secret) {
      throw new BadRequestException('未配置微信登录参数');
    }

    const url = `${this.getWechatApiBaseUrl()}/sns/jscode2session?appid=${encodeURIComponent(appid)}&secret=${encodeURIComponent(secret)}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`;
    const data: any = await this.requestWechatJson(url);
    const openId = String(data?.openid || '').trim();
    if (!openId) {
      throw new BadRequestException(data?.errmsg || '微信授权失败');
    }

    return {
      appId: appid,
      openId,
      unionId: String(data?.unionid || '').trim() || undefined,
      sessionKey: String(data?.session_key || '').trim() || undefined,
      nickname: undefined,
      avatarUrl: undefined,
      pseudoPhone: `wx_${createHash('md5').update(openId).digest('hex').slice(0, 20)}`,
    };
  }

  async getWechatH5OauthConfig() {
    const h5AppId = await this.systemConfigService.getString(
      SystemConfigService.KEYS.WECHAT_H5_APPID,
      String(process.env.WECHAT_H5_APPID || process.env.WECHAT_MP_APPID || '').trim(),
    );
    const h5AppSecret = await this.systemConfigService.getString(
      SystemConfigService.KEYS.WECHAT_H5_APPSECRET,
      String(process.env.WECHAT_H5_APPSECRET || process.env.WECHAT_MP_APPSECRET || '').trim(),
    );
    const fallbackMiniAppId = await this.systemConfigService.getString(
      SystemConfigService.KEYS.WECHAT_MINI_APPID,
      String(process.env.WECHAT_MINI_APPID || process.env.WECHAT_PAY_APPID || '').trim(),
    );
    const appId = h5AppId ||
      await this.systemConfigService.getString(
        SystemConfigService.KEYS.WECHAT_TRANSFER_APPID,
        String(process.env.WECHAT_TRANSFER_APPID || '').trim(),
      ) || fallbackMiniAppId;
    const appSecret = h5AppSecret ||
      await this.systemConfigService.getString(
        SystemConfigService.KEYS.WECHAT_TRANSFER_APPSECRET,
        String(process.env.WECHAT_TRANSFER_APPSECRET || '').trim(),
      ) ||
      await this.systemConfigService.getString(
        SystemConfigService.KEYS.WECHAT_MINI_APPSECRET,
        String(process.env.WECHAT_MINI_APPSECRET || '').trim(),
      );
    return { appId, appSecret };
  }

  async exchangeWechatH5OAuthCode(code: string) {
    const { appId, appSecret } = await this.getWechatH5OauthConfig();
    if (!appId || !appSecret) {
      throw new BadRequestException('未配置微信网页授权参数');
    }
    const url = `https://api.weixin.qq.com/sns/oauth2/access_token?appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}&code=${encodeURIComponent(String(code || '').trim())}&grant_type=authorization_code`;
    const resp = await fetch(url);
    const data: any = await resp.json();
    const openId = String(data?.openid || '').trim();
    if (!openId) {
      throw new BadRequestException(data?.errmsg || '微信网页授权失败');
    }
    return {
      appId,
      openId,
      unionId: String(data?.unionid || '').trim() || undefined,
      accessToken: String(data?.access_token || '').trim() || undefined,
      refreshToken: String(data?.refresh_token || '').trim() || undefined,
    };
  }

  async getWechatMiniConfig() {
    const appId = await this.systemConfigService.getString(
      SystemConfigService.KEYS.WECHAT_MINI_APPID,
      String(process.env.WECHAT_MINI_APPID || process.env.WECHAT_PAY_APPID || '').trim(),
    );
    const appSecret = await this.systemConfigService.getString(
      SystemConfigService.KEYS.WECHAT_MINI_APPSECRET,
      String(process.env.WECHAT_MINI_APPSECRET || '').trim(),
    );
    return {
      appId: String(appId || '').trim(),
      appSecret: String(appSecret || '').trim(),
    };
  }

  async assertMiniPhoneBound(userId: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { phone: true },
    });
    const phone = String(user?.phone || '').trim();
    if (!phone || phone.startsWith('wx_')) {
      throw new BadRequestException('请先完善资料并绑定手机号');
    }
  }

  async fetchWechatPhoneNumber(code: string) {
    const { appId, appSecret } = await this.getWechatMiniConfig();
    if (!appId || !appSecret) {
      throw new BadRequestException('未配置微信登录参数');
    }

    const apiBaseUrl = this.getWechatApiBaseUrl();
    if (apiBaseUrl.startsWith('http://')) {
      const endpoint = '/wxa/business/getuserphonenumber';
      const startedAt = Date.now();
      const diagnostic = {
        mode: 'wechat_cloud_proxy',
        endpoint,
        tcbEnvIdSuffix: String(process.env.TCB_ENV_ID || '').trim().slice(-8),
        appIdSuffix: appId.slice(-6),
        hasCode: Boolean(String(code || '').trim()),
      };
      this.logger.log(JSON.stringify({ event: 'wechat_phone_exchange_started', ...diagnostic }));

      try {
        // 微信云托管资源复用场景必须声明 code 的来源小程序，否则云代理会
        // 使用环境默认主体的 access_token，进而返回 48001 api unauthorized。
        const requestUrl = `${apiBaseUrl}${endpoint}?from_appid=${encodeURIComponent(appId)}`;
        const phoneResp = await fetch(requestUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: String(code || '').trim() }),
        });
        const responseText = await phoneResp.text();
        let phoneData: any = {};
        try {
          phoneData = responseText ? JSON.parse(responseText) : {};
        } catch {
          phoneData = {};
        }

        const phoneNumber = String(phoneData?.phone_info?.phoneNumber || '').trim();
        if (!phoneResp.ok || !phoneNumber) {
          const rawMessage = String(phoneData?.errmsg || '').trim();
          const ridMatch = rawMessage.match(/\brid:\s*([^\s]+)/i);
          this.logger.error(JSON.stringify({
            event: 'wechat_phone_exchange_failed',
            ...diagnostic,
            durationMs: Date.now() - startedAt,
            httpStatus: phoneResp.status,
            wechatErrCode: phoneData?.errcode ?? null,
            wechatErrMsg: rawMessage || null,
            requestId: ridMatch?.[1] || null,
            responseContentType: phoneResp.headers.get('content-type') || null,
            responsePreview: rawMessage ? null : responseText.slice(0, 300),
          }));

          if (/api unauthorized/i.test(rawMessage)) {
            throw new BadRequestException(
              `微信手机号接口未获当前云托管环境授权，请配置 ${endpoint}${ridMatch?.[1] ? `（RID: ${ridMatch[1]}）` : ''}`,
            );
          }
          throw new BadRequestException(rawMessage || `获取微信手机号失败（HTTP ${phoneResp.status}）`);
        }

        this.logger.log(JSON.stringify({
          event: 'wechat_phone_exchange_succeeded',
          ...diagnostic,
          durationMs: Date.now() - startedAt,
          httpStatus: phoneResp.status,
        }));
        return phoneNumber;
      } catch (error: any) {
        if (!(error instanceof BadRequestException)) {
          this.logger.error(JSON.stringify({
            event: 'wechat_phone_exchange_request_error',
            ...diagnostic,
            durationMs: Date.now() - startedAt,
            errorName: String(error?.name || error?.constructor?.name || 'Error'),
            errorCode: String(error?.code || ''),
            message: String(error?.message || '微信手机号接口请求失败').slice(0, 500),
            causeCode: String(error?.cause?.code || ''),
            causeMessage: String(error?.cause?.message || '').slice(0, 500),
          }));
        }
        throw error;
      }
    }

    const tokenResp = await fetch(
      `${apiBaseUrl}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}`,
    );
    const tokenData: any = await tokenResp.json();
    const accessToken = String(tokenData?.access_token || '').trim();
    if (!accessToken) {
      throw new BadRequestException(tokenData?.errmsg || '获取微信 access_token 失败');
    }

    const phoneResp = await fetch(
      `${apiBaseUrl}/wxa/business/getuserphonenumber?access_token=${encodeURIComponent(accessToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: String(code || '').trim() }),
      },
    );
    const phoneData: any = await phoneResp.json();
    const phoneNumber = String(phoneData?.phone_info?.phoneNumber || '').trim();
    if (!phoneNumber) {
      throw new BadRequestException(phoneData?.errmsg || '获取微信手机号失败');
    }
    return phoneNumber;
  }

  async completeMiniProfile(
    userId: number,
    body: { nickname?: string; avatarUrl?: string; phoneCode?: string },
  ) {
    const nickname = String(body?.nickname || '').trim();
    const avatarUrl = String(body?.avatarUrl || '').trim();
    const phoneCode = String(body?.phoneCode || '').trim();

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        wechatBindings: {
          orderBy: [{ lastLoginAt: 'desc' as const }, { updatedAt: 'desc' as const }],
          take: 1,
        },
      },
    });
    if (!user) throw new NotFoundException('用户不存在');
    const currentPhone = String(user.phone || '').trim();
    const phoneBound = !!currentPhone && !currentPhone.startsWith('wx_');
    if (phoneBound && phoneCode) {
      throw new BadRequestException('手机号已与会员身份绑定，不支持自行修改');
    }
    if (!phoneBound && !phoneCode) {
      throw new BadRequestException('首次完善会员资料需要授权绑定手机号');
    }

    let phone: string | null = null;
    if (!phoneBound && phoneCode) {
      phone = await this.fetchWechatPhoneNumber(phoneCode);
    }
    const shouldUpdateUserName = user.userType !== UserType.STAFF;

    let targetUserId = userId;
    const existingUser = phone && phone !== user.phone
      ? await this.prisma.user.findFirst({
          where: {
            phone,
            id: { not: userId },
          },
          select: { id: true },
        })
      : null;

    if (existingUser?.id) {
      targetUserId = await this.mergeMiniUserToExistingUser({
        sourceUserId: userId,
        targetUserId: existingUser.id,
        nickname,
        avatarUrl,
        phone: phone || undefined,
      });
      return {
        userId: targetUserId,
        merged: true,
      };
    }

    const latestBinding = Array.isArray(user.wechatBindings) ? user.wechatBindings[0] : null;
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          ...(shouldUpdateUserName ? { name: nickname || user.name } : {}),
          avatar: avatarUrl || user.avatar,
          phone: phone || user.phone,
        },
      });

      if (latestBinding) {
        await tx.userWechatBinding.update({
          where: { id: latestBinding.id },
          data: {
            nickname: nickname || latestBinding.nickname,
            avatarUrl: avatarUrl || latestBinding.avatarUrl,
          },
        });
      }
    });

    return {
      userId,
      merged: false,
    };
  }

  private async mergeMiniUserToExistingUser(input: {
    sourceUserId: number;
    targetUserId: number;
    nickname?: string;
    avatarUrl?: string;
    phone?: string;
  }) {
    const { sourceUserId, targetUserId, nickname, avatarUrl, phone } = input;
    if (sourceUserId === targetUserId) return targetUserId;

    await this.prisma.$transaction(async (tx) => {
      const [sourceUser, targetUser, sourceProfile, targetProfile, sourcePointAccount, targetPointAccount, sourceWallet, targetWallet] =
        await Promise.all([
          tx.user.findUnique({ where: { id: sourceUserId } }),
          tx.user.findUnique({ where: { id: targetUserId } }),
          tx.memberProfile.findUnique({ where: { userId: sourceUserId } }),
          tx.memberProfile.findUnique({ where: { userId: targetUserId } }),
          tx.memberPointAccount.findUnique({ where: { userId: sourceUserId } }),
          tx.memberPointAccount.findUnique({ where: { userId: targetUserId } }),
          tx.walletAccount.findUnique({ where: { userId: sourceUserId } }),
          tx.walletAccount.findUnique({ where: { userId: targetUserId } }),
        ]);

      if (!sourceUser || !targetUser) {
        throw new NotFoundException('用户不存在');
      }

      await tx.systemAnnouncementRead.deleteMany({
        where: {
          userId: sourceUserId,
          announcementId: {
            in: (
              await tx.systemAnnouncementRead.findMany({
                where: { userId: targetUserId },
                select: { announcementId: true },
              })
            ).map((item) => item.announcementId),
          },
        },
      });

      await tx.orderParticipant.deleteMany({
        where: {
          userId: sourceUserId,
          dispatchId: {
            in: (
              await tx.orderParticipant.findMany({
                where: { userId: targetUserId },
                select: { dispatchId: true },
              })
            ).map((item) => item.dispatchId),
          },
        },
      });

      await tx.orderSettlement.deleteMany({
        where: {
          userId: sourceUserId,
          OR: (
            await tx.orderSettlement.findMany({
              where: { userId: targetUserId },
              select: { dispatchId: true, settlementType: true },
            })
          ).map((item) => ({
            dispatchId: item.dispatchId,
            settlementType: item.settlementType,
          })),
        },
      });

      await tx.userWechatBinding.updateMany({
        where: { userId: sourceUserId },
        data: { userId: targetUserId },
      });
      await tx.userCoupon.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.userNotification.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.systemAnnouncementRead.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.recharge.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.memberPointTransaction.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.memberRechargeOrder.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.userLog.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.order.updateMany({ where: { dispatcherId: sourceUserId }, data: { dispatcherId: targetUserId } });
      await tx.productReview.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.orderParticipant.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.orderSettlement.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.walletTransaction.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.walletHold.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.walletWithdrawalRequest.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.chestUserAccount.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.chestOpenRecord.updateMany({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      await tx.chestPromoBundleItem.updateMany({ where: { assignedUserId: sourceUserId }, data: { assignedUserId: targetUserId } });

      if (sourceProfile && targetProfile) {
        await tx.memberProfile.update({
          where: { userId: targetUserId },
          data: {
            totalRechargeAmount: this.round2(this.toAmount(targetProfile.totalRechargeAmount) + this.toAmount(sourceProfile.totalRechargeAmount)),
            totalConsumeAmount: this.round2(this.toAmount(targetProfile.totalConsumeAmount) + this.toAmount(sourceProfile.totalConsumeAmount)),
            annualContribution: Number(targetProfile.annualContribution || 0) + Number(sourceProfile.annualContribution || 0),
            lastRechargeAt: targetProfile.lastRechargeAt || sourceProfile.lastRechargeAt,
          },
        });
        await tx.memberProfile.delete({ where: { userId: sourceUserId } });
      } else if (sourceProfile && !targetProfile) {
        await tx.memberProfile.update({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      }

      if (sourcePointAccount && targetPointAccount) {
        await tx.memberPointAccount.update({
          where: { userId: targetUserId },
          data: {
            availablePoints: Number(targetPointAccount.availablePoints || 0) + Number(sourcePointAccount.availablePoints || 0),
            totalEarnedPoints: Number(targetPointAccount.totalEarnedPoints || 0) + Number(sourcePointAccount.totalEarnedPoints || 0),
            totalSpentPoints: Number(targetPointAccount.totalSpentPoints || 0) + Number(sourcePointAccount.totalSpentPoints || 0),
          },
        });
        await tx.memberPointAccount.delete({ where: { userId: sourceUserId } });
      } else if (sourcePointAccount && !targetPointAccount) {
        await tx.memberPointAccount.update({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      }

      if (sourceWallet && targetWallet) {
        const targetEarningFrozen = this.toAmount((targetWallet as any).earningFrozenBalance ?? 0);
        const sourceEarningFrozen = this.toAmount((sourceWallet as any).earningFrozenBalance ?? 0);
        const targetWithdrawFrozen = this.toAmount((targetWallet as any).withdrawFrozenBalance ?? 0);
        const sourceWithdrawFrozen = this.toAmount((sourceWallet as any).withdrawFrozenBalance ?? 0);
        await tx.walletAccount.update({
          where: { userId: targetUserId },
          data: {
            availableBalance: this.round2(this.toAmount(targetWallet.availableBalance) + this.toAmount(sourceWallet.availableBalance)),
            frozenBalance: this.round2(this.toAmount(targetWallet.frozenBalance) + this.toAmount(sourceWallet.frozenBalance)),
            earningFrozenBalance: this.round2(targetEarningFrozen + sourceEarningFrozen),
            withdrawFrozenBalance: this.round2(targetWithdrawFrozen + sourceWithdrawFrozen),
            depositBalance: this.round2(this.toAmount(targetWallet.depositBalance) + this.toAmount(sourceWallet.depositBalance)),
          },
        });
        await tx.walletAccount.delete({ where: { userId: sourceUserId } });
      } else if (sourceWallet && !targetWallet) {
        await tx.walletAccount.update({ where: { userId: sourceUserId }, data: { userId: targetUserId } });
      }

      await tx.user.update({
        where: { id: targetUserId },
        data: {
          phone: phone || targetUser.phone,
          ...(targetUser.userType !== UserType.STAFF ? { name: nickname || targetUser.name || sourceUser.name } : {}),
          avatar: avatarUrl || targetUser.avatar || sourceUser.avatar,
          lastLoginAt: new Date(),
        },
      });

      await tx.user.delete({ where: { id: sourceUserId } });
    });

    return targetUserId;
  }
}

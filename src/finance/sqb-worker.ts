import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  BadGatewayException,
  ServiceUnavailableException,
} from '@nestjs/common';
export function syncMode() {
  const mode = process.env.SQB_SYNC_MODE?.trim();
  return (mode === 'preview' || mode === 'import') &&
    process.env.SQB_STORE_NO?.trim() &&
    process.env.SQB_WORKER_URL &&
    (process.env.SQB_WORKER_SECRET?.length || 0) >= 32
    ? mode
    : 'off';
}
// This setting applies only to scheduled jobs. Historical month previews are never scheduled writes.
export function dailyCatchupDays() {
  const value = Number(process.env.SQB_DAILY_CATCHUP_DAYS);
  return Number.isSafeInteger(value) && value >= 1 && value <= 31 ? value : 7;
}
// Earlier trading days are reserved for manual reconciliation, even on
// installations that still have the original month-wide configuration.
export const firstDailyStatement = '2026-12-20';
const syncHours = [15, 18, 22];
const syncMinute = 15;
export const syncCron = `0 ${syncMinute} ${syncHours.join(',')} * * *`;
export function syncSchedule() {
  const from = process.env.SQB_SYNC_FROM?.trim();
  if (
    syncMode() === 'off' ||
    !from ||
    !/^\d{4}-\d{2}-\d{2}$/.test(from) ||
    !Number.isFinite(Date.parse(from)) ||
    new Date(from).toISOString().slice(0, 10) !== from
  )
    return { from: null, times: [] };
  return {
    from: from < firstDailyStatement ? firstDailyStatement : from,
    times: syncHours.map((hour) => `${hour}:${syncMinute}`),
  };
}

// The last elapsed Shanghai slot also covers a restart after midnight.
export function dueSlot(now: Date) {
  const local = new Date(+now + 8 * 3600000);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const slot = [...syncHours]
    .reverse()
    .find((h) => minutes >= h * 60 + syncMinute);
  if (slot === undefined) local.setUTCDate(local.getUTCDate() - 1);
  return {
    key:
      local.toISOString().slice(0, 10) +
      '/' +
      (slot ?? syncHours[syncHours.length - 1]),
    offset: slot === undefined ? 2 : 1,
  };
}

export function syncHint() {
  const mode = syncMode();
  if (mode === 'off')
    return '采集未启用，请检查 SQB_SYNC_MODE、门店号、采集器地址和密钥。';
  const hints: string[] = [];
  if (mode === 'preview')
    hints.push('当前仅试算，不保存。自动入账需设置 SQB_SYNC_MODE=import。');
  if (!syncSchedule().from)
    hints.push(
      '定时任务未启用，请设置有效的 SQB_SYNC_FROM（首个交易日 YYYY-MM-DD）。',
    );
  return hints.join(' ');
}

export class StatementTransportError extends BadGatewayException {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

// A gateway may reframe the response as chunked or compress it. Bound the
// decoded stream even when Content-Length is absent or describes wire bytes.
async function readStatement(response: Response) {
  const fail = (message: string, retry = false): never => {
    throw new StatementTransportError(message, retry);
  };
  const { status, headers, body } = response;
  if (status !== 200) {
    await body?.cancel().catch(() => {});
    if (status === 409) fail('采集器忙或请求重复（409）', true);
    if (status === 401 || status === 403)
      fail('采集器鉴权失败，请核对密钥和系统时间');
    const stage = headers.get('x-sqb-error');
    if (stage === 'LOGIN_REQUIRED') fail('收钱吧登录需人工核查');
    if (stage === 'EXPORT_FAILED') fail('收钱吧导出未完成，请查采集器导出日志');
    fail(
      '采集服务返回 HTTP ' + status,
      [408, 429, 502, 503, 504].includes(status),
    );
  }
  if (!body) return fail('采集器未返回文件', true);
  const limit = 5242880;
  const encoding = headers.get('content-encoding')?.toLowerCase();
  const length = headers.get('content-length');
  const digest = headers.get('x-sqb-sha256');
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    if (
      !/^application\/octet-stream(?:;|$)/i.test(
        headers.get('content-type') || '',
      )
    )
      fail('采集响应并非账单文件，请检查网关与服务地址');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))
      fail('采集账单长度异常');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) fail('采集账单超过 5 MB 限制');
      chunks.push(Buffer.from(value));
    }
    if (
      !size ||
      (length !== null &&
        (!encoding || encoding === 'identity') &&
        size !== Number(length))
    )
      fail('账单传输不完整', true);
    const buffer = Buffer.concat(chunks, size);
    if (digest && createHash('sha256').update(buffer).digest('hex') !== digest)
      fail('账单传输校验失败', true);
    return buffer;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function getStatement(day: string) {
  if (syncMode() === 'off')
    throw new ServiceUnavailableException('未配置收钱吧自动同步');
  const url = new URL(process.env.SQB_WORKER_URL);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new ServiceUnavailableException('采集器地址需为 HTTPS');
  const ts = String(Date.now()),
    nonce = randomBytes(16).toString('hex');
  const signature = createHmac('sha256', process.env.SQB_WORKER_SECRET)
    .update([day, ts, nonce].join('\n'))
    .digest('hex');
  try {
    const response = await fetch(new URL('/statement', url), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(180000),
      headers: {
        'accept-encoding': 'identity',
        'x-sqb-day': day,
        'x-sqb-ts': ts,
        'x-sqb-nonce': nonce,
        'x-sqb-signature': signature,
      },
    });
    return await readStatement(response);
  } catch (error) {
    if (error instanceof StatementTransportError) throw error;
    throw new StatementTransportError(
      ['AbortError', 'TimeoutError'].includes(error?.name)
        ? '等待采集响应超时'
        : '采集器连接或文件传输中断',
      true,
    );
  }
}

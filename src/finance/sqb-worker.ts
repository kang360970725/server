import { createHmac, randomBytes } from 'node:crypto';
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
        'x-sqb-day': day,
        'x-sqb-ts': ts,
        'x-sqb-nonce': nonce,
        'x-sqb-signature': signature,
      },
    });
    const size = Number(response.headers.get('content-length'));
    if (
      !response.ok ||
      !size ||
      size > 5242880 ||
      response.headers.get('content-encoding')
    )
      throw Error();
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length !== size) throw Error();
    return buffer;
  } catch {
    throw new BadGatewayException('采集失败，请查看采集服务登录与导出状态');
  }
}

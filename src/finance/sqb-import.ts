import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { receiptRange, shanghaiReceiptDay } from './receipt-reconciliation';
import * as sax from 'sax';

export type Bill = {
  key: string;
  day: string;
  time: string;
  refs: string[];
  cents: number;
  fee: number | null;
};
function fail(message: string): never {
  throw new BadRequestException(message);
}
function csv(buf: Buffer) {
  let s: string;
  try {
    s = new TextDecoder('utf8', { fatal: true }).decode(buf);
  } catch {
    s = new TextDecoder('gb18030').decode(buf);
  }
  const sep = s.split(/\r?\n/).some((l) => l.includes('\t') && !l.includes(','))
    ? '\t'
    : ',';
  const rows: string[][] = [];
  let row: string[] = [],
    cell = '',
    quoted = false;
  for (let i = 0; i <= s.length; i++) {
    const c = s[i] ?? '\n';
    if (c === '"') {
      if (quoted && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (c === sep || c === '\n')) {
      row.push(cell.trim());
      cell = '';
      if (c === '\n') {
        rows.push(row);
        row = [];
      }
    } else cell += c;
    if (rows.length > 12000 || row.length > 256) fail('请按日拆分明细文件');
  }
  if (quoted) fail('CSV 引号未闭合');
  return rows;
}
// Only read flat statement cells. Never evaluate macros, formulas or external links.
function xlsx(buf: Buffer) {
  let size = 0;
  const files = unzipSync(buf, {
    filter: (f) => {
      if (!/^xl\/(sharedStrings|worksheets\/sheet1)\.xml$/.test(f.name))
        return false;
      size += f.originalSize;
      if (size > 24000000) fail('表格解压后超过 24 MB，请按日拆分');
      return true;
    },
  });
  const strings: string[] = [],
    rows: string[][] = [];
  for (const file of ['xl/sharedStrings.xml', 'xl/worksheets/sheet1.xml']) {
    if (!files[file]) continue;
    const parser = sax.parser(true);
    let type = '',
      value = '',
      col = 0,
      read = false,
      row: string[] = [];
    parser.ondoctype = () => fail('不支持此 XML 格式');
    parser.onopentag = ({ name, attributes: a }) => {
      if (name === 'row') {
        row = [];
        col = 0;
      }
      if (name === 'si' || name === 'c') value = '';
      if (name === 'c') {
        type = a.t || '';
        const letters = String(a.r || '').match(/^[A-Z]+/)?.[0];
        if (letters)
          col =
            [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1;
        if (col >= 256) fail('列数过多，请保留交易明细列');
      }
      if (name === 't' || name === 'v') read = true;
    };
    parser.ontext = (t) => {
      if (read) value += t;
    };
    parser.onclosetag = (name) => {
      if (name === 't' || name === 'v') read = false;
      if (name === 'si') strings.push(value);
      if (name === 'c')
        row[col++] = (
          type === 's' ? strings[Number(value)] || '' : value
        ).trim();
      if (name === 'row') {
        rows.push(row);
        if (rows.length > 12000) fail('请按日拆分明细文件');
      }
    };
    parser.write(Buffer.from(files[file]).toString('utf8')).close();
  }
  return rows;
}
const names = {
  time: '交易完成时间|交易时间|支付时间|收款时间|交易日期时间|付款时间|完成时间',
  id: '收钱吧流水号|收钱吧订单号|交易流水号|交易单号|流水号|平台订单号|订单号|收钱吧交易号',
  merchant: '商户订单号|商户单号|商户流水号|商户订单编号',
  store: '门店号',
  serial: '商户流水号',
  internal: '商户内部订单号',
  currency: '币种/货币类型|币种',
  settlement: '结算金额',
  third:
    '收款通道订单号|第三方订单号|支付渠道订单号|微信支付宝订单号|渠道订单号|支付流水号',
  refundId: '退款流水号|退款单号|退款订单号|商户退款单号',
  amount: '交易金额|收款金额|订单金额|实收金额|支付金额|金额|交易总额',
  refund: '退款金额|退货金额',
  kind: '交易类型/交易模式|交易类型|收支类型|业务类型|类型',
  status: '交易状态|订单状态|状态',
  fee: '支付手续费|手续费|交易手续费|服务费',
};
function cents(raw: string, n: number) {
  const s = raw.replace(/[,￥¥\s]/g, '');
  if (!/^[+-]?\d{1,8}(\.\d{1,2})?$/.test(s) || Math.abs(Number(s)) > 20000000)
    fail('第 ' + n + ' 行金额格式异常，请使用元为单位');
  return Math.round(Number(s) * 100);
}
export function parseBill(buf: Buffer) {
  let rows: string[][];
  try {
    rows = buf[0] === 80 && buf[1] === 75 ? xlsx(buf) : csv(buf);
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    fail('无法读取文件，请使用未加密的 XLSX 或 CSV');
  }
  const cols = {} as Record<keyof typeof names, number>;
  const start = rows.slice(0, 30).findIndex((row) => {
    const headers = row.map((v) => v.replace(/[\s（()）元]/g, ''));
    for (const k of Object.keys(names) as (keyof typeof names)[])
      cols[k] =
        names[k]
          .split('|')
          .map((v) => headers.indexOf(v))
          .find((i) => i >= 0) ?? -1;
    return (
      cols.time >= 0 &&
      cols.amount >= 0 &&
      [cols.id, cols.merchant, cols.third].some((i) => i >= 0)
    );
  });
  if (start < 0)
    fail('首张表需要交易时间、交易金额和交易流水号或商户订单号，请核对表头');
  const items = new Map<string, Bill>();
  let footer: string | undefined;
  let settlement = 0;
  let missingStore = false;
  const stores = new Set<string>();
  let skipped = 0,
    duplicates = 0;
  for (let i = start + 1; i < rows.length; i++) {
    const row = rows[i],
      n = i + 1,
      get = (k: keyof typeof names) =>
        (row[cols[k]] || '').trim().replace(/^['=]/, '').trim();
    if (!row.some(Boolean) || /^(合计|总计|汇总)/.test(row.find(Boolean) || ''))
      continue;
    const first = row.find(Boolean)?.trim() || '';
    if (/^总交易成功金额为[：:]/.test(first)) {
      if (footer) fail('存在多份汇总，请分开导入');
      footer = row.join(',');
      continue;
    }
    if (footer && /^说明[：:]/.test(first)) continue;
    if (footer) fail('汇总后仍有交易行，请核对原文件');
    if (get('currency') && get('currency') !== 'CNY') fail('仅支持人民币交易');
    if (get('store')) stores.add(get('store'));
    else missingStore = true;
    const status = get('status');
    if (/失败|已关闭|未支付|已取消|处理中|待支付/.test(status)) {
      skipped++;
      continue;
    }
    if (
      status &&
      !/^(交易成功|支付成功|收款成功|退款成功|成功|已支付|已完成|已收款|已退款|部分退款|正常|SUCCESS|PAID)$/.test(
        status,
      )
    )
      fail('第 ' + n + ' 行状态无法识别，请导出成功交易明细');
    let time = get('time').replace(/\//g, '-').replace('T', ' ');
    if (/^\d{5}(\.\d+)?$/.test(time))
      time = new Date(Math.round((Number(time) - 25569) * 86400) * 1000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ');
    const m = time.match(
      /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/,
    );
    if (!m) fail('第 ' + n + ' 行缺少完整交易时间');
    const day = [m[1], m[2].padStart(2, '0'), m[3].padStart(2, '0')].join('-');
    receiptRange({ startDate: day, endDate: day });
    if (
      day > shanghaiReceiptDay(new Date()) ||
      +m[4] > 23 ||
      +m[5] > 59 ||
      +(m[6] || 0) > 59
    )
      fail('第 ' + n + ' 行日期或时间异常');
    time =
      day + ' ' + m[4].padStart(2, '0') + ':' + m[5] + ':' + (m[6] || '00');
    const raw = cents(get('amount'), n);
    const isRefund =
      raw < 0 ||
      /退款|退货|退回|REFUND/.test(get('kind')) ||
      status === '退款成功';
    const refund = get('refund') ? Math.abs(cents(get('refund'), n)) : 0;
    if (!isRefund && (refund || /已退款|部分退款/.test(status)))
      fail('第 ' + n + ' 行为汇总退款，请导出收款与退款分行的交易明细');
    const amount = isRefund ? -(refund || Math.abs(raw)) : raw;
    const refs = [
      isRefund ? get('refundId') : '',
      get('id'),
      cols.internal >= 0 ? get('serial') : '',
      get('third'),
      get('merchant'),
      get('internal'),
    ].filter((x) => x && x !== '-' && x !== '--');
    if (
      !amount ||
      !refs.length ||
      refs.some((x) => x.length > 128 || /^\d+(\.\d+)?e[+-]?\d+$/i.test(x))
    )
      fail('第 ' + n + ' 行金额或流水号无效，长单号请使用文本格式');
    const key = createHash('sha256')
      .update((isRefund ? 'R:' : 'P:') + refs[0])
      .digest('hex');
    const item = {
      key,
      day,
      time,
      refs: [...new Set(refs)],
      cents: amount,
      fee: get('fee') ? cents(get('fee'), n) : null,
    };
    if (items.has(key)) {
      if (JSON.stringify(items.get(key)) !== JSON.stringify(item))
        fail('第 ' + n + ' 行流水号相同但内容冲突，请检查退款单号或金额');
      duplicates++;
    }
    if (cols.settlement >= 0) settlement += cents(get('settlement'), n);
    items.set(key, item);
  }
  if (!items.size || items.size > 5000) fail('每次请导入 1 至 5000 条成功交易');
  const lines = [...items.values()];
  if (footer) {
    const read = (name: string) => {
      const field = footer
        .split(/[,，]/)
        .map((v) => v.trim())
        .find((v) => v.startsWith(name + '为'));
      if (!field) fail('缺少收钱吧汇总字段 ' + name);
      return field.split(/[：:]/)[1]?.trim() || '';
    };
    if (
      String(lines.length) !== read('总交易成功笔数') ||
      lines.reduce((a, b) => a + b.cents, 0) !==
        cents(read('总交易成功金额'), rows.length) ||
      lines.some((l) => l.fee === null) ||
      lines.reduce((a, b) => a + b.fee, 0) !==
        cents(read('手续费'), rows.length) ||
      cols.settlement < 0 ||
      settlement !== cents(read('结算金额'), rows.length)
    )
      fail('明细笔数、金额、手续费或结算金额与收钱吧汇总不符，请检查文件');
  }
  return {
    lines,
    duplicates,
    skipped,
    verified: !!footer,
    stores: [...stores],
    missingStore,
    settlement: cols.settlement >= 0 ? settlement : null,
  };
}

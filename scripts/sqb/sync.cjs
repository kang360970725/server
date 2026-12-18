// Run from the server project. No database connection or writes in preview mode.
require('ts-node/register/transpile-only');
const fs = require('node:fs/promises');
const { parseArgs } = require('node:util');
const { parseBill } = require('../../src/finance/sqb-import');
const {
  shanghaiReceiptDay,
  receiptRange,
} = require('../../src/finance/receipt-reconciliation');
const { download, limit, check } = require('./browser.cjs');
async function run() {
  const { values: args } = parseArgs({
    options: {
      day: { type: 'string' },
      file: { type: 'string' },
      login: { type: 'boolean' },
      apply: { type: 'boolean' },
    },
  });
  const now = new Date(),
    today = shanghaiReceiptDay(now);
  const day = args.day ?? shanghaiReceiptDay(new Date(+now - 86400000));
  receiptRange({ startDate: day, endDate: day });
  check(day < today, '仅允许已结束的交易日');
  if (args.login) {
    check(!args.apply && !args.file, '登录需单独执行');
    return download(day, true);
  }
  if (!args.file)
    check(
      (now.getUTCHours() + 8) % 24 >= 15,
      '请在北京时间 15:00 后获取结算账单',
    );
  if (args.file) check((await fs.stat(args.file)).size <= limit, '文件过大');
  const buf = args.file
    ? await fs.readFile(args.file)
    : await download(day, false);
  const { lines, skipped, verified, duplicates, stores, settlement } =
    parseBill(buf);
  check(
    verified && !duplicates && lines.every((l) => l.day === day),
    '日期、汇总或去重校验失败',
  );
  const sum = (fn) => lines.reduce((a, l) => a + fn(l), 0);
  const net = sum((l) => l.cents);
  console.log(
    JSON.stringify({
      day,
      success: lines.length,
      skipped,
      grossCents: sum((l) => Math.max(0, l.cents)),
      refundCents: sum((l) => Math.max(0, -l.cents)),
      netCents: net,
      feeCents: sum((l) => l.fee),
      settlementCents: settlement,
      apply: !!args.apply,
    }),
  );
  if (!args.apply) return;
  check(
    stores.length === 1 && stores[0] === process.env.SQB_STORE_NO,
    '请核实门店号',
  );
  const api = new URL(process.env.BLUECAT_API);
  check(
    (api.protocol === 'https:' ||
      (api.protocol === 'http:' &&
        ['localhost', '127.0.0.1'].includes(api.hostname))) &&
      !api.username &&
      !api.password &&
      !api.search &&
      !api.hash &&
      process.env.BLUECAT_TOKEN,
    '请配置安全的管理端 API 与授权',
  );
  const post = async (route, body) => {
    const headers = { Authorization: 'Bearer ' + process.env.BLUECAT_TOKEN };
    if (typeof body === 'string') headers['Content-Type'] = 'application/json';
    const res = await fetch(
      api.href.replace(/\/$/, '') + '/finance/sqb/' + route,
      {
        method: 'POST',
        body,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(60000),
      },
    );
    check(
      res.ok,
      '同步请求失败 HTTP ' + res.status + '，请检查授权、日账或流水冲突',
    );
    return res.json();
  };
  const send = (confirm) => {
    const form = new FormData();
    form.append('file', new Blob([buf]), 'statement.xlsx');
    form.append('syncDay', day);
    if (confirm) form.append('confirm', confirm);
    return post('import', form);
  };
  const preview = await send();
  check(
    preview.verified &&
      preview.token &&
      preview.days.length === 1 &&
      preview.days[0] === day &&
      preview.settlement === settlement,
    '服务端版本或预览异常',
  );
  if (preview.count) {
    check(
      preview.count === lines.length &&
        preview.gross - preview.refund === net &&
        !preview.duplicates,
      '部分已导入，请人工核对',
    );
    await send(preview.token);
  }
  const report = await post('list', JSON.stringify({ day }));
  check(
    report.count === lines.length && report.gross - report.refund === net,
    '系统已存明细与文件不一致，请人工核对',
  );
  const statuses = {};
  let system = 0;
  for (const r of report.rows) {
    statuses[r.status] = (statuses[r.status] || 0) + 1;
    system += r.receipt?.cents || 0;
  }
  console.log(
    JSON.stringify({
      day,
      added: preview.count,
      systemCents: system,
      differenceCents: net - system,
      statuses,
    }),
  );
}
run().catch((e) => {
  console.error(
    e.name === 'TimeoutError'
      ? '商户登录已失效或页面有变，请重新登录并检查导出控件'
      : e.message.split('\n')[0],
  );
  process.exitCode = 1;
});

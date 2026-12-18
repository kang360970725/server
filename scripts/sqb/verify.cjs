// Deliberately independent of the importer, admin API and Prisma.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
require('ts-node/register/transpile-only');
const { parseArgs } = require('node:util');
const { parseBill } = require('../../src/finance/sqb-import');
const {
  shanghaiReceiptDay,
  receiptRange,
} = require('../../src/finance/receipt-reconciliation');
const { download } = require('./browser.cjs');
async function verify(day, fetchFile = download) {
  receiptRange({ startDate: day, endDate: day });
  if (!day || day >= shanghaiReceiptDay(new Date()))
    throw Error('仅核验已结束的交易日');
  const bytes = await fetchFile(day, false, true);
  const { lines, verified, duplicates, skipped, settlement, stores } =
    parseBill(bytes);
  if (
    !verified ||
    duplicates ||
    stores.length !== 1 ||
    lines.some((l) => l.day !== day)
  )
    throw Error('日期、门店、重复流水或汇总校验未通过');
  const sum = (fn) => lines.reduce((n, l) => n + fn(l), 0);
  return {
    day,
    success: lines.length,
    skipped,
    netCents: sum((l) => l.cents),
    feeCents: sum((l) => l.fee),
    settlementCents: settlement,
  };
}
if (require.main === module) {
  const { values } = parseArgs({ options: { day: { type: 'string' } } });
  verify(values.day ?? shanghaiReceiptDay(new Date(Date.now() - 86400000)))
    .then((summary) => console.log('只读验证通过', summary))
    .catch((e) => {
      console.error(
        e.name === 'TimeoutError'
          ? '商户页面未能在时限内完成，需核对页面控件或登录状态'
          : e.message.split('\n')[0].replace(/https?:\/\/\S+/g, '[地址已隐藏]'),
      );
      process.exitCode = 1;
    });
}
module.exports = { verify };

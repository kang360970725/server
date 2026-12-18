// Only the mysql client runs. No Nest bootstrap, job scheduler, migrations or writes.
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const config = path.resolve(
  __dirname,
  '../.env.equipment-rental-production.local',
);
function read(select, schema) {
  const args = [
    '--defaults-file=' + config,
    '--ssl-mode=REQUIRED',
    '--connect-timeout=8',
    '--batch',
    '--skip-column-names',
    '--default-character-set=utf8mb4',
  ];
  if (schema) args.push('--database=' + schema);
  const result = spawnSync('mysql', args, {
    input: 'START TRANSACTION READ ONLY;\n' + select + ';\nROLLBACK;\n',
    encoding: 'utf8',
    timeout: 20000,
  });
  if (result.status !== 0) {
    const code = result.stderr?.match(/ERROR (\d+)/)?.[1];
    throw new Error(
      code === '2026'
        ? 'TLS 连接失败，未继续查询。'
        : 'MySQL 只读查询失败 ' + (code || result.error?.code || ''),
    );
  }
  return result.stdout.trim();
}
try {
  const schema = read(
    "SELECT TABLE_SCHEMA FROM information_schema.TABLES WHERE TABLE_NAME IN ('offline_fee_bills','equipment_rental_bills') GROUP BY TABLE_SCHEMA HAVING COUNT(*)=2",
  );
  if (!/^[a-zA-Z0-9_-]+$/.test(schema))
    throw new Error('未找到唯一包含两类账单的库，已停止。');
  const rows = read(
    `SELECT kind, billMonth, COUNT(*),COUNT(DISTINCT userId),SUM(remainingAmount) FROM (
 SELECT '线下费用' kind,billMonth,userId,remainingAmount FROM offline_fee_bills WHERE remainingAmount>0
 UNION ALL
 SELECT '设备租赁费',billMonth,userId,remainingAmount FROM equipment_rental_bills WHERE status='PENDING'
 ) bills GROUP BY kind,billMonth ORDER BY billMonth DESC,kind`,
    schema,
  );
  console.log('类型\t账期\t账单数\t人数\t待结金额（元）');
  console.log(rows || '无待结账单');
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}

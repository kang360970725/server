const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const shanghaiReceiptDay = (date) =>
  new Date(+date + 28800000).toISOString().slice(0, 10);
const { signIn, transactions: url } = require('./auth.cjs');
const limit = 5242880;
function unpack(bytes) {
  const { unzipSync } = require('fflate');
  const names = [];
  const parts = unzipSync(bytes, {
    filter(entry) {
      if (names.length >= 256) throw Error('压缩包文件过多');
      names.push(entry.name);
      if (!/\.xlsx$/i.test(entry.name)) return false;
      check(
        names.length === 1 && entry.originalSize <= limit,
        '多文件或文件过大，请人工核查',
      );
      return true;
    },
  });
  if (names.includes('xl/worksheets/sheet1.xml')) return bytes;
  check(
    names.length === 1 && Object.keys(parts).length === 1,
    '需要单一 XLSX 文件',
  );
  return Buffer.from(Object.values(parts)[0]);
}
function check(ok, msg) {
  if (!ok) throw new Error(msg);
}

async function download(day, login, verify = false, fresh = false) {
  const { chromium } = require('playwright');
  const profile = path.join(
    os.homedir(),
    '.bluecat-sqb',
    verify ? 'verify-chrome' : 'chrome',
  );
  await fs.mkdir(profile, { recursive: true, mode: 0o700 });
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: process.platform === 'linux' ? undefined : 'chrome',
    env: Object.fromEntries(
      ['PATH', 'HOME', 'LANG', 'TMPDIR', 'TZ', 'XDG_RUNTIME_DIR']
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    ),
    headless: !login,
    acceptDownloads: true,
    timezoneId: 'Asia/Shanghai',
    locale: 'zh-CN',
  });
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    page.setDefaultTimeout(12000);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const button = (name) => page.getByRole('button', { name, exact: true });
    if (verify) {
      console.log(await signIn(page));
    }
    if (login)
      console.log('请在独立窗口登录并打开流水明细，验证完成后窗口自动关闭。');
    await button('订单导出').waitFor({ timeout: login ? 240000 : 20000 });
    check(
      new URL(page.url()).origin === new URL(url).origin,
      '商户页面地址异常',
    );
    if (login) return;
    const stamp = day.replaceAll('-', '');
    const row = page
      .getByRole('row')
      .filter({ hasText: '流水明细' + stamp + '_' + stamp })
      .filter({ hasText: '流水下载' });
    const list = button('任务列表');
    await list.click();
    const title = page.getByText('对账单、订单下载', { exact: true }).first();
    await title.waitFor();
    await page
      .getByRole('columnheader', { name: '申请时间' })
      .first()
      .waitFor();
    const close = async () => {
      await button('Close').click();
      await title.waitFor({ state: 'hidden' });
    };
    const today = shanghaiReceiptDay(new Date());
    // Only reuse today's export after the provider's afternoon fee update.
    let recent = row.filter({
      hasText:
        verify && !fresh
          ? new RegExp('生成成功|生成中')
          : new RegExp(today + ' (1[5-9]|2[0-3]):'),
    });
    await page
      .locator('.ant-spin-spinning')
      .first()
      .waitFor({ state: 'hidden' });
    if (fresh) {
      // Never trust an existing, potentially filtered, same-day export.
      const prior = (await row.allTextContents()).flatMap(
        (t) => t.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g) || [],
      );
      if (prior.length)
        recent = recent.filter({ hasNotText: new RegExp(prior.join('|')) });
    }
    if (fresh || !(await recent.count())) {
      console.log('按交易日申请导出');
      await close();
      await page.getByText('自定义', { exact: true }).first().click();
      for (const [label, time] of [
        ['开始日期', '00:00'],
        ['结束日期', '23:59'],
      ]) {
        const input = page.getByPlaceholder(label, { exact: true });
        await input.click();
        const editor = page
          .locator(
            '.ant-calendar-picker-container:visible input.ant-calendar-input, .ant-picker-dropdown:visible input',
          )
          .first();
        if (!(await input.isEditable()))
          await editor.waitFor({ timeout: 1500 }).catch(() => {});
        if (!(await input.isEditable()) && !(await editor.isVisible())) {
          const target = page.locator('[title="' + day + '"]:visible');
          if (!(await target.count())) {
            const prev = page.locator('.ant-picker-header-prev-btn:visible');
            if ((await prev.count()) === 1) await prev.click();
          }
          if ((await target.count()) !== 1) throw Error('未找到对应日期');
          await target.first().click();
          const ok = page.getByText(/^确\s*定$/).filter({ visible: true });
          if ((await ok.count()) === 1) await ok.click();
          continue;
        }
        const field = (await editor.isVisible()) ? editor : input;
        await field.fill(day + ' ' + time);
        await field.press('Enter');
      }
      const verifyDates = async () => {
        for (const [label, time] of [
          ['开始日期', '00:00'],
          ['结束日期', '23:59'],
        ])
          check(
            (await page
              .getByPlaceholder(label, { exact: true })
              .inputValue()) ===
              day + ' ' + time,
            '时间范围未生效，停止导出',
          );
      };
      await verifyDates();
      await page.getByRole('button', { name: /^查\s*询$/ }).click();
      await page
        .locator('.ant-spin-spinning')
        .first()
        .waitFor({ state: 'hidden' });
      await verifyDates();

      await button('订单导出').click();
    }
    for (let i = 0; i < 24; i++) {
      if (!(await title.isVisible())) {
        const dialog = page.getByRole('dialog').filter({ hasText: /导出/ });
        const confirm = dialog.getByRole('button', { name: /^确\s*(定|认)$/ });
        if (await confirm.isVisible()) await confirm.click();
        if (!(await title.isVisible())) await list.click();
      }
      await title.waitFor();
      if (await recent.count()) {
        const task = recent.first();
        check(
          !(await task.getByText('生成失败', { exact: true }).count()),
          '导出失败',
        );
        if (await task.getByText('生成成功', { exact: true }).count()) {
          const link = task.getByText('下载', { exact: true });
          // The platform renders a text action without a reliable link role.
          // Listen across the context because the download can open in a new tab.
          await link.waitFor();
          const [file] = await Promise.all([
            ctx.waitForEvent('download', { timeout: 45000 }),
            link.click(),
          ]);
          const local = await file.path();
          check((await fs.stat(local)).size <= limit, '文件过大，请人工核查');
          return unpack(await fs.readFile(local));
        }
      }
      await close();
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    throw new Error('未找到当天生成的目标日期文件，请查看任务列表');
  } finally {
    await ctx.close();
  }
}
module.exports = { download, limit, check, unpack };

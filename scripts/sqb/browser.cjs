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

// Wait for the provider's modal animation before touching the task list.
// Never click the export button a second time if the outcome is uncertain.
async function openTasks(page, title, list, afterSubmit, step) {
  const confirm = page
    .locator('.ant-modal:visible, [role="dialog"]:visible')
    .filter({ hasText: /导出/ })
    .getByRole('button', { name: /^确\s*(定|认)$/ })
    .first();
  const waitForOutcome = async () => {
    try {
      await Promise.any(
        [title, confirm].map((el) =>
          el.waitFor({ state: 'visible', timeout: 4500 }),
        ),
      );
    } catch (error) {
      if (!error.errors?.every((e) => e.name === 'TimeoutError')) throw error;
    }
  };
  if (afterSubmit) await waitForOutcome();
  if (
    afterSubmit &&
    !(await title.isVisible()) &&
    (await confirm.isVisible())
  ) {
    step('CONFIRM');
    await confirm.click();
    await confirm.waitFor({ state: 'hidden' });
    await title.waitFor({ timeout: 2000 }).catch((e) => {
      if (e.name !== 'TimeoutError') throw e;
    });
  }
  step('TASK_LIST');
  if (!(await title.isVisible())) await list.click();
  await title.waitFor();
  await page.getByRole('columnheader', { name: '申请时间' }).first().waitFor();
  await page
    .locator('.ant-spin-spinning:visible')
    .first()
    .waitFor({ state: 'hidden' });
}

// The 15:00 release threshold is relative to the trade date (worker.cjs).
// For catch-up runs it may already have elapsed several days ago.
async function applicationTimes(page, rows) {
  const index = await page
    .getByRole('columnheader', { name: '申请时间' })
    .first()
    .evaluate((header) => header.cellIndex);
  return rows.evaluateAll(
    (items, col) =>
      items.map((row) => {
        const text = row.cells?.[col]?.textContent?.trim() || '';
        return text.replace(/\s+/g, ' ');
      }),
    index,
  );
}

function freshApplication(times, prior, submitted, now) {
  let found;
  for (const stamp of times) {
    if (prior.has(stamp) || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(stamp))
      continue;
    const at = Date.parse(stamp.replace(' ', 'T') + '+08:00');
    if (
      !Number.isFinite(at) ||
      at < Math.floor(submitted / 1000) * 1000 ||
      at > now + 5000
    )
      continue;
    check(!found, '多个新导出任务');
    found = stamp;
  }
  return found;
}

function failureCode(e) {
  if (e?.name === 'TimeoutError') return 'TIMEOUT';
  const msg = String(e?.message || '');
  if (/strict mode violation/.test(msg)) return 'MULTIPLE_ELEMENTS';
  if (/未找到对应日期/.test(msg)) return 'DATE_NOT_FOUND';
  if (/时间范围未生效/.test(msg)) return 'DATE_MISMATCH';
  if (msg === '多个新导出任务') return 'AMBIGUOUS_TASK';
  if (/^导出失败$/.test(msg)) return 'PROVIDER_FAILED';
  if (/未找到当天生成/.test(msg)) return 'NO_FRESH_TASK';
  if (/文件过大|文件过多/.test(msg)) return 'FILE_LIMIT';
  if (/closed|crashed/i.test(msg)) return 'BROWSER_CLOSED';
  return 'ERROR';
}

// The merchant calendar uses read-only inputs. Jump to the required month
// instead of assuming a previous-month click will always find the target.
async function pickDate(page, date) {
  const target = page.locator('td[title="' + date + '"]:visible');
  if (!(await target.count())) {
    const year = page.locator('.ant-picker-year-btn:visible');
    const current = Number((await year.innerText()).match(/\d{4}/)?.[0]);
    const diff = current - Number(date.slice(0, 4));
    check(Number.isInteger(diff) && Math.abs(diff) <= 100, '未找到对应日期');
    await page.locator('.ant-picker-month-btn:visible').click();
    for (let i = 0; i < Math.abs(diff); i++) {
      const direction = diff > 0 ? 'prev' : 'next';
      await page
        .locator('.ant-picker-header-super-' + direction + '-btn:visible')
        .click();
      await year
        .filter({ hasText: String(current - Math.sign(diff) * (i + 1)) })
        .waitFor();
    }
    await page.locator('td[title="' + date.slice(0, 7) + '"]:visible').click();
  }
  await target.waitFor();
  check(
    (await target.count()) === 1 &&
      !(await target.getAttribute('class'))?.includes('disabled'),
    '未找到对应日期',
  );
  await target.click();
  const ok = page.getByText(/^确\s*定$/).filter({ visible: true });
  if ((await ok.count()) === 1) await ok.click();
}
async function download(
  day,
  login,
  verify = false,
  fresh = false,
  endDay = day,
) {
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
  let stage = 'OPEN';
  const started = Date.now();
  const step = (next) => {
    if (stage !== next && fresh)
      console.log('SQB', day, next, Date.now() - started, 'ms');
    stage = next;
  };
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    page.setDefaultTimeout(20000);
    if (fresh) await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const button = (name) => page.getByRole('button', { name, exact: true });
    if (verify) {
      step('LOGIN');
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
      .filter({
        hasText: '流水明细' + stamp + '_' + endDay.replaceAll('-', ''),
      })
      .filter({ hasText: '流水下载' });
    const list = button('任务列表');
    step('BASELINE');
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
    const reusable = row.filter({
      hasText: verify
        ? new RegExp('生成成功|生成中')
        : new RegExp(today + ' (1[5-9]|2[0-3]):'),
    });
    await page
      .locator('.ant-spin-spinning')
      .first()
      .waitFor({ state: 'hidden' });
    const prior = fresh
      ? new Set(await applicationTimes(page, row))
      : undefined;
    const submit = fresh || !(await reusable.count());
    let submitted, application;
    if (submit) {
      step('CLOSE_BASELINE');
      await close();
      step('CUSTOM_RANGE');
      await page.getByText('自定义', { exact: true }).first().click();
      const bounds = [
        ['开始日期', day, '00:00'],
        ['结束日期', endDay, '23:59'],
      ];
      for (const [label, date, time] of bounds) {
        step(label === '开始日期' ? 'START_DATE' : 'END_DATE');
        const input = page.getByPlaceholder(label, { exact: true });
        await input.click();
        const editors = page
          .locator(
            '.ant-calendar-picker-container:visible input.ant-calendar-input:visible, .ant-picker-dropdown:visible input:visible',
          )
          .filter({ visible: true });
        const editor = editors.nth(
          label === '结束日期' && (await editors.count()) > 1 ? 1 : 0,
        );
        if (!(await input.isEditable()))
          await editor.waitFor({ timeout: 1500 }).catch(() => {});
        if (!(await input.isEditable()) && !(await editor.isVisible())) {
          await pickDate(page, date);
          continue;
        }
        const field = (await editor.isVisible()) ? editor : input;
        await field.fill(date + ' ' + time);
        await field.press('Enter');
      }
      const verifyDates = async () => {
        for (const [label, date, time] of bounds)
          check(
            (await page
              .getByPlaceholder(label, { exact: true })
              .inputValue()) ===
              date + ' ' + time,
            '时间范围未生效，停止导出',
          );
      };
      step('VERIFY_RANGE');
      await verifyDates();
      step('QUERY');
      await page.getByRole('button', { name: /^查\s*询$/ }).click();
      await page
        .locator('.ant-spin-spinning')
        .first()
        .waitFor({ state: 'hidden' });
      await verifyDates();

      step('SUBMIT');
      submitted = Date.now();
      await button('订单导出').click();
      step('SUBMIT_CLICKED');
    }
    for (let i = 0; i < 24; i++) {
      await openTasks(page, title, list, submit && i === 0, step);
      step('FIND_FRESH_TASK');
      let recent = reusable;
      if (fresh) {
        const times = await applicationTimes(page, row);
        const stamp = freshApplication(times, prior, submitted, Date.now());
        if (stamp) {
          check(!application || application === stamp, '多个新导出任务');
          application = stamp;
        }
        // Re-locate by time instead of a row index that may change during a refresh.
        recent = stamp
          ? row.filter({
              has: page.getByRole('cell', { name: stamp, exact: true }),
            })
          : null;
      }
      const count = recent ? await recent.count() : 0;
      if (count) {
        if (fresh) check(count === 1, '多个新导出任务');
        const task = fresh ? recent : recent.first();
        check(
          !(await task.getByText('生成失败', { exact: true }).count()),
          '导出失败',
        );
        if (await task.getByText('生成成功', { exact: true }).count()) {
          step('DOWNLOAD_LINK');
          const link = task.getByText('下载', { exact: true });
          // The platform renders a text action without a reliable link role.
          // Listen across the context because the download can open in a new tab.
          await link.waitFor();
          step('DOWNLOAD');
          const [file] = await Promise.all([
            ctx.waitForEvent('download', { timeout: 45000 }),
            link.click(),
          ]);
          step('SAVE');
          const local = await file.path();
          check((await fs.stat(local)).size <= limit, '文件过大，请人工核查');
          step('UNPACK');
          const bytes = unpack(await fs.readFile(local));
          step('FILE_READY');
          return bytes;
        }
      }
      step('CLOSE_TASK_LIST');
      await close();
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    step('FIND_FRESH_TASK');
    throw new Error('未找到当天生成的目标日期文件，请查看任务列表');
  } catch (e) {
    if (fresh)
      console.error(
        'SQB',
        day,
        stage,
        failureCode(e),
        Date.now() - started,
        'ms',
      );
    throw e;
  } finally {
    await ctx.close();
  }
}
module.exports = {
  pickDate,
  freshApplication,
  download,
  limit,
  check,
  unpack,
  openTasks,
  failureCode,
};

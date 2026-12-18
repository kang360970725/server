const { execFileSync } = require('node:child_process');
const path = require('node:path');
const origin = 'https://s.shouqianba.com';
const transactions = origin + '/s-upay/transaction';
const policy = 'https://www.shouqianba.com/privacy.html';

function credentials() {
  if (process.platform === 'linux') {
    const {
      SQB_USERNAME: account,
      SQB_PASSWORD: password,
      SQB_PRIVACY_ACCEPTED,
    } = process.env;
    if (!account || !password || SQB_PRIVACY_ACCEPTED !== policy)
      throw Error('未配置商户凭据或未确认隐私政策');
    return { account, password };
  }
  try {
    const data = JSON.parse(
      execFileSync(
        '/usr/bin/swift',
        [path.join(__dirname, 'keychain.swift'), 'read'],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 60000,
          maxBuffer: 8192,
          encoding: 'utf8',
        },
      ),
    );
    if (data.consent === policy && data.account && data.password) return data;
  } catch {}
  throw Error('未配置或钥匙串访问失败，请先运行配置收钱吧.command');
}
function isLogin(address) {
  const u = new URL(address);
  return (
    u.origin === origin && u.pathname === '/login' && !u.username && !u.password
  );
}
function assertLogin(page) {
  if (!isLogin(page.url())) throw Error('登录地址异常，已停止');
}
async function signIn(page, getCredentials = credentials) {
  const ready = page.getByRole('button', { name: '订单导出', exact: true });
  const password = page.locator('input[type=password]:visible');
  const account = page.getByPlaceholder('账号', { exact: true });
  await ready.or(password).first().waitFor({ timeout: 25000 });
  if ((await ready.isVisible()) && new URL(page.url()).origin === origin)
    return '已有会话';
  assertLogin(page);
  const link = page.getByRole('link', {
    name: '《收钱吧隐私政策》',
    exact: true,
  });
  const href = new URL(await link.getAttribute('href'), page.url());
  if (![policy, 'https://shouqianba.com/privacy.html'].includes(href.href))
    throw Error('隐私政策链接变化，请人工确认');
  const initialChallenge = page
    .getByText(/请完成安全验证|请输入验证码|请拖动滑块|请完成验证/)
    .first();
  if (await initialChallenge.isVisible()) throw Error('需人工验证，未提交密码');
  const data = getCredentials();
  assertLogin(page);
  // Scope handles to the original document. Do not retry submission or log browser errors with field values.
  try {
    const user = await account.elementHandle(),
      pass = await password.elementHandle();
    const agree = page.getByRole('checkbox', {
      name: /我已阅读并同意.*收钱吧隐私政策/,
    });
    if (!(await agree.isChecked())) await agree.check();
    assertLogin(page);
    await user.fill(data.account);
    assertLogin(page);
    await pass.fill(data.password);
    assertLogin(page);
    await page.getByRole('button', { name: /^登\s*录$/ }).click();
  } catch {
    throw Error('登录表单操作未完成，未重试');
  }
  try {
    await page.waitForURL(
      (u) => u.origin === origin && !u.pathname.startsWith('/login'),
      { timeout: 18000 },
    );
  } catch {
    if (
      await page
        .getByText(/验证码|滑块|安全验证|人机验证|设备验证/)
        .first()
        .isVisible()
    )
      throw Error('收钱吧要求额外验证，已暂停');
    throw Error('未确认登录成功，请检查凭据或平台验证要求。未重试');
  }
  if (!(await ready.isVisible()))
    await page.goto(transactions, { waitUntil: 'domcontentloaded' });
  await ready.waitFor({ timeout: 20000 });
  if (new URL(page.url()).origin !== origin) throw Error('商户域名异常');
  return '账号密码登录成功';
}
module.exports = { signIn, isLogin, transactions };

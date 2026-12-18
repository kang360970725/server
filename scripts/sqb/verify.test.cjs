const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verify } = require('./verify.cjs');
const { signIn, isLogin } = require('./auth.cjs');
const day = '2025-01-01';
const file = Buffer.from(
  [
    '交易完成时间,商户流水号,收款金额,支付手续费,结算金额,门店号',
    day + ' 00:02:00,000123,12.34,0.05,12.29,0001',
    '总交易成功金额为：12.34, 总交易成功笔数为: 1, 手续费为: 0.05, 结算金额为: 12.29',
  ].join('\n'),
);
test('only accept the official login origin and exact path', () => {
  assert(isLogin('https://s.shouqianba.com/login'));
  for (const value of [
    'http://s.shouqianba.com/login',
    'https://s.shouqianba.com.example.org/login',
    'https://s.shouqianba.com/register',
    'https://example.org@s.shouqianba.com/login',
  ])
    assert(!isLogin(value));
});
test('read-only verification checks day and shows no identifiers', async () => {
  const summary = await verify(day, async (...args) => {
    assert.deepEqual(args, [day, false, true]);
    return file;
  });
  assert.deepEqual(summary, {
    day,
    success: 1,
    skipped: 0,
    netCents: 1234,
    feeCents: 5,
    settlementCents: 1229,
  });
  await assert.rejects(
    verify('2025-01-02', async () => file),
    /日期/,
  );
  await assert.rejects(
    verify('2999-01-01', async () => assert.fail()),
    /已结束/,
  );
});
function mock({
  challenge = false,
  session = false,
  fail = false,
  wrongPolicy = false,
} = {}) {
  let url = 'https://s.shouqianba.com/login',
    submits = 0;
  const element = {
    first: () => element,
    or: () => element,
    waitFor: async () => {},
    isVisible: async () => session || submits > 0,
    elementHandle: async () => element,
    fill: async () => {},
    isChecked: async () => false,
    check: async () => {},
    click: async () => {
      submits++;
    },
    getAttribute: async () =>
      wrongPolicy
        ? 'https://example.org/privacy.html'
        : 'https://www.shouqianba.com/privacy.html',
  };
  return {
    url: () => url,
    getByRole: () => element,
    locator: () => element,
    getByPlaceholder: () => element,
    getByText: () => ({ first: () => ({ isVisible: async () => challenge }) }),
    waitForURL: async () => {
      if (fail) throw Error();
      url = 'https://s.shouqianba.com/s-upay/transaction';
    },
    submits: () => submits,
  };
}
test('session reuse, policy changes and challenges do not access secrets', async () => {
  const stop = () => assert.fail();
  assert.equal(await signIn(mock({ session: true }), stop), '已有会话');
  await assert.rejects(signIn(mock({ challenge: true }), stop), /人工验证/);
  await assert.rejects(signIn(mock({ wrongPolicy: true }), stop), /隐私政策/);
});
test('submit once only even if sign-in fails', async () => {
  const dummy = () => ({ account: 'test', password: 'test' });
  for (const fail of [true, false]) {
    const page = mock({ fail });
    if (fail) await assert.rejects(signIn(page, dummy), /未重试/);
    else assert.equal(await signIn(page, dummy), '账号密码登录成功');
    assert.equal(page.submits(), 1);
  }
});
test('unwrap one merchant ZIP in memory, accept plain XLSX and reject split exports', () => {
  const { zipSync, strToU8 } = require('fflate');
  const { unpack } = require('./browser.cjs');
  const xlsx = Buffer.from(
    zipSync({ 'xl/worksheets/sheet1.xml': strToU8('<worksheet/>') }),
  );
  assert.deepEqual(unpack(xlsx), xlsx);
  assert.deepEqual(unpack(zipSync({ '流水明细1.xlsx': xlsx })), xlsx);
  assert.throws(() => unpack(zipSync({ '1.xlsx': xlsx, '2.xlsx': xlsx })));
  assert.throws(() => unpack(zipSync({ 'readme.txt': strToU8('text') })));
});

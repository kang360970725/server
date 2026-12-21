const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openTasks, failureCode } = require('./browser.cjs');

function fixture(mode) {
  let ready = false,
    visible = false;
  const calls = [];
  const timeout = () =>
    Object.assign(new Error('private page details'), { name: 'TimeoutError' });
  const title = {
    isVisible: async () => ready,
    async waitFor() {
      if (mode === 'auto') ready = true;
      if (!ready) throw timeout();
    },
  };
  const confirm = {
    isVisible: async () => visible,
    async waitFor({ state }) {
      if (state === 'hidden') return assert.equal(visible, false);
      if (mode !== 'late') throw timeout();
      await new Promise((resolve) => setImmediate(resolve));
      visible = true;
    },
    async click() {
      assert.equal(visible, true);
      calls.push('confirm');
      visible = false;
      ready = true;
    },
  };
  const list = {
    async click() {
      assert.equal(visible, false);
      calls.push('list');
      ready = true;
    },
  };
  const page = {
    locator() {
      return this;
    },
    filter() {
      return this;
    },
    getByRole(role) {
      return role === 'button' ? { first: () => confirm } : this;
    },
    first() {
      return this;
    },
    async waitFor() {
      assert.ok(ready);
    },
  };
  return { calls, run: () => openTasks(page, title, list, true, () => {}) };
}
for (const [mode, expected] of [
  ['late', ['confirm']],
  ['auto', []],
  ['manual', ['list']],
]) {
  test('task list ' + mode, async () => {
    const f = fixture(mode);
    await f.run();
    assert.deepEqual(f.calls, expected);
  });
}
test('diagnostics do not echo merchant text', () => {
  assert.equal(failureCode(new Error('private row content')), 'ERROR');
  assert.equal(
    failureCode(new Error('strict mode violation: private row content')),
    'MULTIPLE_ELEMENTS',
  );
  assert.equal(
    failureCode(Object.assign(new Error('private'), { name: 'TimeoutError' })),
    'TIMEOUT',
  );
  assert.equal(
    failureCode(new Error('时间范围未生效，停止导出')),
    'DATE_MISMATCH',
  );
});

const { freshApplication } = require('./browser.cjs');
test('Dec 19 catch-up at Dec 21 14:04 trusts only a newly submitted Shanghai task', () => {
  const start = Date.parse('2026-12-21T14:04:23.193+08:00');
  const seen = '2026-12-21 14:04:23';
  const old = ['2026-12-20 18:15:11', '2026-12-21 14:04:22', seen];
  const prior = new Set([seen]);
  const pick = (rows) => freshApplication(rows, prior, start, start + 160000);
  assert.equal(pick([...old, '2026-12-21 15:15:11']), undefined);
  const stamp = '2026-12-21 14:04:24';
  assert.equal(pick([...old, stamp]), stamp);
  assert.throws(() => pick([stamp, stamp]), /多个/);
  assert.throws(() => pick([stamp, '2026-12-21 14:04:25']), /多个/);
  assert.equal(failureCode(new Error('多个新导出任务')), 'AMBIGUOUS_TASK');
});
test('a new task can appear in the same second or across midnight', () => {
  const start = Date.parse('2026-12-21T23:59:59.910+08:00');
  for (const stamp of ['2026-12-21 23:59:59', '2026-12-22 00:00:01'])
    assert.equal(
      freshApplication([stamp], new Set(), start, start + 3000),
      stamp,
    );
});

test('read-only calendar chooses the correct historical year, month and day', async () => {
  const { pickDate } = require('./browser.cjs');
  let year = 2026,
    picked = '',
    month = '';
  const page = {
    locator(selector) {
      return {
        count: async () => (month === '2024-03' ? 1 : 0),
        innerText: async () => year + '年',
        getAttribute: async () => 'enabled',
        filter({ hasText }) {
          assert.equal(hasText, String(year));
          return this;
        },
        waitFor: async () => {},
        click: async () => {
          if (selector.includes('super-prev')) year--;
          else if (selector.includes('month-btn')) month = 'picker';
          else if (selector.includes('2024-03-05')) {
            assert.equal(month, '2024-03');
            picked = '2024-03-05';
          } else if (selector.includes('2024-03')) {
            assert.equal(month, 'picker');
            assert.equal(year, 2024);
            month = '2024-03';
          } else assert.fail(selector);
        },
      };
    },
    getByText: () => ({ filter: () => ({ count: async () => 0 }) }),
  };
  await pickDate(page, '2024-03-05');
  assert.equal(picked, '2024-03-05');
});

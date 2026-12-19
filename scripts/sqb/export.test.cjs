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

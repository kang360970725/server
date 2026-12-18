const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, createHmac } = require('node:crypto');
const { worker } = require('./worker.cjs');
test('worker requires a fresh signature, refuses replay and only requests freshly exported history', async (t) => {
  const key = randomBytes(32).toString('hex');
  const day = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  let calls = 0;
  const server = worker(key, async (...args) => {
    calls++;
    assert.deepEqual(args, [day, false, true, true]);
    return Buffer.from('sample');
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/statement';
  const ts = String(Date.now()),
    nonce = randomBytes(16).toString('hex');
  const headers = {
    'x-sqb-day': day,
    'x-sqb-ts': ts,
    'x-sqb-nonce': nonce,
    'x-sqb-signature': createHmac('sha256', key)
      .update([day, ts, nonce].join('\n'))
      .digest('hex'),
  };
  const post = (h) => fetch(url, { method: 'POST', headers: h });
  assert.equal((await post({})).status, 401);
  assert.equal(
    (await post({ ...headers, 'x-sqb-day': '2000-01-01' })).status,
    401,
  );
  assert.equal(await (await post(headers)).text(), 'sample');
  assert.equal((await post(headers)).status, 409);
  assert.equal(calls, 1);
});

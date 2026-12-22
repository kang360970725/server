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

test('signed historical range and individual day work beyond seven days, never cross months', async (t) => {
  const key = randomBytes(32).toString('hex');
  const calls = [];
  const server = worker(key, async (...args) => {
    calls.push(args);
    return Buffer.from('ok');
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  async function send(value, signed = value) {
    const nonce = randomBytes(16).toString('hex'),
      ts = String(Date.now());
    return (
      await fetch('http://127.0.0.1:' + server.address().port + '/statement', {
        method: 'POST',
        headers: {
          'x-sqb-ts': ts,
          'x-sqb-nonce': nonce,
          'x-sqb-day': value,
          'x-sqb-signature': createHmac('sha256', key)
            .update([signed, ts, nonce].join('\n'))
            .digest('hex'),
        },
      })
    ).status;
  }
  assert.equal(await send('2024-02-01..2024-02-29'), 200);
  assert.equal(await send('2024-01-01'), 200);
  assert.equal(
    await send('2024-02-01..2024-02-28', '2024-02-01..2024-02-29'),
    401,
  );
  for (const invalid of [
    '2024-02-01..2024-03-01',
    '2025-02-29',
    '2024-01-04..2024-01-01',
    '2999-01-01',
  ])
    assert.equal(await send(invalid), 400);
  assert.deepEqual(calls, [
    ['2024-02-01', false, true, true, '2024-02-29'],
    ['2024-01-01', false, true, true],
  ]);
});

test('two signed replicas share only an active same-day export', async (t) => {
  const secret = randomBytes(32).toString('hex');
  const day = '2024-01-02';
  let release;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  let count = 0;
  const server = worker(secret, async () => {
    count++;
    await wait;
    return Buffer.from('workbook');
  });
  let arrived = 0;
  server.on('request', () => {
    if (++arrived === 2) release();
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const send = () => {
    const ts = String(Date.now()),
      nonce = randomBytes(16).toString('hex');
    return fetch('http://127.0.0.1:' + server.address().port + '/statement', {
      method: 'POST',
      headers: {
        'x-sqb-ts': ts,
        'x-sqb-nonce': nonce,
        'x-sqb-day': day,
        'x-sqb-signature': createHmac('sha256', secret)
          .update([day, ts, nonce].join('\n'))
          .digest('hex'),
      },
    });
  };
  for (const response of await Promise.all([send(), send()])) {
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'workbook');
    assert.match(response.headers.get('x-sqb-sha256'), /^[0-9a-f]{64}$/);
  }
  assert.equal(count, 1);
  await (await send()).text();
  assert.equal(count, 2);
});

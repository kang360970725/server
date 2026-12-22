// Private fetch service. No application DB, admin tokens or file upload endpoints.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
const http = require('node:http');
const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { download } = require('./browser.cjs');
function worker(secret, collect = download) {
  if (!secret || secret.length < 32) throw Error('SQB_WORKER_SECRET 未配置');
  const seen = new Map();
  let active;
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const end = (code) => {
      res.writeHead(code);
      res.end();
    };
    if (req.method === 'GET' && req.url === '/health') return end(200);
    if (req.method !== 'POST' || req.url !== '/statement') return end(404);
    const {
      'x-sqb-day': day,
      'x-sqb-ts': ts,
      'x-sqb-nonce': nonce,
      'x-sqb-signature': signature,
    } = req.headers;
    const now = Date.now();
    if (
      !/^\d{4}-\d\d-\d\d(?:\.\.\d{4}-\d\d-\d\d)?$/.test(day) ||
      !/^\d{13}$/.test(ts) ||
      Math.abs(now - Number(ts)) > 120000 ||
      !/^\w{32}$/.test(nonce) ||
      !/^\w{64}$/.test(signature)
    )
      return end(401);
    const expected = createHmac('sha256', secret)
      .update([day, ts, nonce].join('\n'))
      .digest('hex');
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))
      return end(401);
    for (const [k, expiry] of seen) if (expiry < now) seen.delete(k);
    if (seen.has(nonce) || (active && active.day !== day)) return end(409);
    seen.set(nonce, now + 240000);
    // Both endpoints of a range are covered by the existing signature.
    const [start, endDay = start] = day.split('..');
    const valid = (d) => {
      const at = Date.parse(d + 'T00:00:00+08:00');
      return (
        Number.isFinite(at) &&
        new Date(at + 28800000).toISOString().slice(0, 10) === d &&
        now >= at + 39 * 3600000
      );
    };
    if (
      !valid(start) ||
      !valid(endDay) ||
      start > endDay ||
      start.slice(0, 7) !== endDay.slice(0, 7)
    )
      return end(400);
    // Independently authenticated replicas can share the same in-flight export.
    // Never cache a file after completion or reuse it for a different date.
    res.once('close', () => {
      if (!res.writableFinished)
        console.warn('SQB', day, 'CLIENT_DISCONNECTED');
    });
    try {
      if (!active) {
        const file = Promise.resolve()
          .then(() =>
            start === endDay
              ? collect(start, false, true, true)
              : collect(start, false, true, true, endDay),
          )
          .finally(() => {
            active = undefined;
          });
        active = { day, file };
      }
      const data = await active.file;
      if (res.destroyed) return;
      res.on('finish', () =>
        console.log('SQB', day, 'RESPONSE_SENT', data.length),
      );
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': data.length,
        'X-SQB-SHA256': createHash('sha256').update(data).digest('hex'),
      });
      res.end(data);
    } catch (e) {
      const code = /验证|登录|凭据/.test(e.message)
        ? 'LOGIN_REQUIRED'
        : 'EXPORT_FAILED';
      console.error('SQB', day, code);
      if (!res.headersSent && !res.destroyed) {
        res.setHeader('X-SQB-Error', code);
        end(502);
      }
    }
  });
}
if (require.main === module)
  worker(process.env.SQB_WORKER_SECRET).listen(
    Number(process.env.PORT || 8080),
    '0.0.0.0',
  );
module.exports = { worker };

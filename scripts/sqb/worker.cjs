// Private fetch service. No application DB, admin tokens or file upload endpoints.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
const http = require('node:http');
const { createHmac, timingSafeEqual } = require('node:crypto');
const { download } = require('./browser.cjs');
function worker(secret, collect = download) {
  if (!secret || secret.length < 32) throw Error('SQB_WORKER_SECRET 未配置');
  const seen = new Map();
  let busy = false;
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
      !/^\d{4}-\d\d-\d\d$/.test(day) ||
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
    if (seen.has(nonce) || busy) return end(409);
    seen.set(nonce, now + 240000);
    const start = Date.parse(day + 'T00:00:00+08:00');
    if (
      !Number.isFinite(start) ||
      new Date(start + 28800000).toISOString().slice(0, 10) !== day ||
      now < start + 39 * 3600000 ||
      now - start > 8 * 86400000
    )
      return end(400);
    busy = true;
    try {
      const data = await collect(day, false, true, true);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': data.length,
      });
      res.end(data);
    } catch (e) {
      console.error(
        'SQB',
        day,
        /验证|登录|凭据/.test(e.message) ? 'LOGIN_REQUIRED' : 'EXPORT_FAILED',
      );
      end(502);
    } finally {
      busy = false;
    }
  });
}
if (require.main === module)
  worker(process.env.SQB_WORKER_SECRET).listen(
    Number(process.env.PORT || 8080),
    '0.0.0.0',
  );
module.exports = { worker };

// Приём запросов разрешения от electron/permmcp.cjs: локальный HTTP только на 127.0.0.1 с одноразовым токеном.
// Ответ держится открытым, пока человек не решит в окне ThreadWork.
const http = require('http');
const crypto = require('crypto');

/** onAsk({ runId, tag, toolName, input, toolUseId }) → Promise<{ behavior, ... }>. Возвращает Promise<{ url, token }>. */
function startBroker(onAsk) {
  const token = crypto.randomBytes(24).toString('hex');
  const server = http.createServer((req, res) => {
    const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const got = String(req.headers.authorization || '');
    const want = `Bearer ${token}`;
    if (req.method !== 'POST' || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) {
      return reply(403, { behavior: 'deny', message: 'forbidden' });
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 2_000_000) req.destroy(); });
    req.on('end', async () => {
      try {
        const ask = JSON.parse(body);
        reply(200, await onAsk(ask));
      } catch (e) {
        reply(200, { behavior: 'deny', message: `ThreadWork error: ${e.message}` });
      }
    });
  });
  server.requestTimeout = 0; // человек может думать сколько угодно
  server.headersTimeout = 60000;
  server.timeout = 0;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/ask`, token, server }));
  });
}

module.exports = { startBroker };

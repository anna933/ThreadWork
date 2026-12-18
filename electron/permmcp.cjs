// MCP-сервер разрешений для `claude -p --permission-prompt-tool mcp__threadwork__approve`.
// Запускается самим Claude Code (stdio) через exe приложения с ELECTRON_RUN_AS_NODE=1.
// Каждый запрос разрешения уходит в ThreadWork (локальный HTTP, токен из env) и ждёт решения человека.
// Без зависимостей: JSON-RPC 2.0 построчно по stdin/stdout.
const http = require('http');

const URL_ = process.env.TW_PERM_URL || '';
const TOKEN = process.env.TW_PERM_TOKEN || '';
const RUN_ID = process.env.TW_RUN_ID || '';
const TAG = process.env.TW_TAG || '';

const TOOL = {
  name: 'approve',
  description: 'Asks the ThreadWork user to allow or deny a tool call. Used by Claude Code as the permission prompt tool.',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string' },
      input: { type: 'object' },
      tool_use_id: { type: 'string' },
    },
    required: ['tool_name', 'input'],
  },
};

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

/** Спросить приложение; любой сбой связи — отказ (безопасный выбор), Claude получит причину. */
function ask(args) {
  return new Promise((resolve) => {
    const deny = (why) => resolve({ behavior: 'deny', message: `ThreadWork could not ask the user (${why}). Treat this as denied.` });
    if (!URL_) return deny('no app connection');
    const body = JSON.stringify({ runId: RUN_ID, tag: TAG, toolName: args.tool_name, input: args.input || {}, toolUseId: args.tool_use_id || '' });
    const req = http.request(URL_, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, 'content-length': Buffer.byteLength(body) } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { deny(`bad answer ${res.statusCode}`); }
      });
    });
    req.on('error', (e) => deny(e.message));
    req.end(body);
  });
}

async function onMessage(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // уведомления (initialized, cancelled) — без ответа
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: {
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'threadwork', version: '1.0.0' },
    } });
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: [TOOL] } });
  if (method === 'tools/call') {
    if (params?.name !== TOOL.name) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${params?.name}` } });
    const decision = await ask(params.arguments || {});
    return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(decision) }] } });
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    onMessage(msg).catch((e) => { if (msg.id != null) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e.message } }); });
  }
});
process.stdin.on('end', () => process.exit(0));

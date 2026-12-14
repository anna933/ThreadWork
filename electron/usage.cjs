// Лимиты подписки Claude: тот же ответ, что команда /usage в Claude Code.
// `claude -p "/usage"` — локальная команда: без запроса к модели и без расхода лимитов; токены не читаем сами.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const store = require('./store.cjs');
const { quoteCmdArg, parseUsage } = require('./logic.cjs');

const isWin = process.platform === 'win32';
let last = null;
let inflight = null;

function runUsage() {
  const dev = store.getSettings().dev;
  const args = ['-p', '/usage', '--output-format', 'json'];
  const cwd = path.join(app.getPath('userData'), 'usage-probe');
  fs.mkdirSync(cwd, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = isWin
      ? spawn([quoteCmdArg(dev.claudePath || 'claude'), ...args.map(quoteCmdArg)].join(' '), { cwd, shell: true, windowsHide: true })
      : spawn(dev.claudePath || 'claude', args, { cwd });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Claude Code не ответил за 60 с')); }, 60000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.stdin.end('');
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out.trim().split('\n').pop());
        if (j.is_error) return reject(new Error(j.result || 'Claude Code вернул ошибку'));
        resolve(String(j.result || ''));
      } catch {
        reject(new Error((err || out || 'Пустой ответ Claude Code').trim().slice(0, 300)));
      }
    });
  });
}

/** { limits, details, checkedAt } — кэш на maxAgeMs. */
async function get(maxAgeMs = 0) {
  if (last && Date.now() - last.checkedAt < maxAgeMs) return last;
  if (!inflight) {
    inflight = runUsage()
      .then((text) => {
        const u = parseUsage(text);
        if (!u.limits.length) throw new Error(text.split('\n').find((l) => l.trim()) || 'Claude Code не вернул лимиты (вход не по подписке?)');
        last = { ...u, checkedAt: Date.now() };
        return last;
      })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

module.exports = { get };

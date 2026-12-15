// Сессии Claude Code с этого компьютера (терминал, приложение Claude, IDE) — для подключения к ThreadWork.
// Только сессии из папок рабочих проектов: пути репозиториев из Настройки → Проекты и папка worktree ThreadWork.
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./store.cjs');
const { sessionMeta, sessionIssueKey, isUnder } = require('./logic.cjs');

const ROOT = path.join(os.homedir(), '.claude', 'projects');
const cache = new Map(); // файл → { mtimeMs, size, meta }

function workRoots(settings) {
  const roots = [];
  for (const p of settings.projects || []) for (const r of p.repos || []) if (r.path) roots.push(r.path);
  if (settings.dev?.worktreesDir) roots.push(settings.dev.worktreesDir);
  return roots;
}

function metaOf(file, st) {
  const c = cache.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.meta;
  const meta = sessionMeta(fs.readFileSync(file, 'utf8'));
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta });
  return meta;
}

/**
 * Список сессий рабочих проектов, свежие сверху.
 * usedIds — id сессий, которые уже ведёт ThreadWork (их не показываем).
 */
function list(usedIds = new Set(), limit = 60) {
  const settings = store.getSettings();
  const roots = workRoots(settings);
  if (!roots.length) return { roots, sessions: [] };
  const jiraProjects = (settings.projects || []).map((p) => p.jiraProject);
  const files = [];
  let dirs = [];
  try { dirs = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return { roots, sessions: [] }; }
  for (const d of dirs) {
    const dir = path.join(ROOT, d.name);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { continue; }
    for (const n of names) {
      try { const st = fs.statSync(path.join(dir, n)); files.push({ file: path.join(dir, n), st }); } catch { /* ignore */ }
    }
  }
  files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const sessions = [];
  for (const { file, st } of files) {
    if (sessions.length >= limit) break;
    let meta;
    try { meta = metaOf(file, st); } catch { continue; }
    if (!meta.sessionId || !meta.cwd || !meta.userTurns || usedIds.has(meta.sessionId)) continue;
    if (!isUnder(meta.cwd, roots)) continue;
    sessions.push({
      file, sessionId: meta.sessionId, cwd: meta.cwd, gitBranch: meta.gitBranch, title: meta.title,
      firstPrompt: meta.firstPrompt, userTurns: meta.userTurns, updatedAt: st.mtimeMs, sizeKb: Math.round(st.size / 1024),
      key: sessionIssueKey(meta, jiraProjects), cwdExists: fs.existsSync(meta.cwd),
      // писали в файл последние 2 минуты — сессия, скорее всего, ещё открыта
      maybeOpen: Date.now() - st.mtimeMs < 2 * 60000,
    });
  }
  return { roots, sessions };
}

/** Файл сессии по id — только из ~/.claude/projects. */
function fileOf(sessionId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId))) throw new Error('Неверный id сессии');
  for (const d of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const f = path.join(ROOT, d.name, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  throw new Error('Файл сессии не найден');
}

module.exports = { list, fileOf, workRoots };

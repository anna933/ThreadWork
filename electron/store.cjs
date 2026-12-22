const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  jira: {
    baseUrl: 'https://netevia.atlassian.net', email: '', boardId: 5, boardName: 'Netevia', onlyMine: false,
    // Поля ревьюеров L1/L2 по проектам (как в skill code-review-board)
    reviewerFields: { NHQ: ['customfield_10557', 'customfield_10558'], SAM: ['customfield_10640', 'customfield_10641'] },
  },
  gitlab: { host: 'git.netevia.dev', group: 'hq', bots: ['GitLabDuo'] },
  // Tempo: списание времени Claude с атрибутом «Claude AI …»; токен — в secrets (safeStorage)
  // dayHours — норма дня, если график Tempo не отдался; fillKey — служебная задача для остатка добивки, который не влез в оценки
  tempo: { baseUrl: 'https://api.tempo.io/4', dayHours: 8, fillKey: '' },
  // Где искать клоны репозиториев для ревью MR, которых нет в настройках проектов
  // worktreesDir — папка для worktree ревью; пусто — внутри клона (.claude/worktrees), как велит /mr-review
  // askFindings — новые замечания ревью не публиковать сразу, а присылать на решение (как после двух раундов)
  review: { reposDir: '', worktreesDir: '', askFindings: false },
  // hq-llm-wiki: правила фреймворка и знания для агентов разработки, след задачи в вики.
  // path пусто — <папка с проектами>\hq-llm-wiki; push — пушить коммит вики в main (иначе коммит остаётся локальным)
  wiki: { enabled: true, path: '', push: false },
  // Отчёт к дейлику: по будням строго в 7:00 EST (UTC−5 круглый год, без перехода на летнее время)
  daily: { enabled: true, time: '07:00', timezone: 'Etc/GMT+5', weekdaysOnly: true, useClaude: true },
  // Проект Jira → линии (целевые ветки) и репозитории. bases: линия → целевая ветка в этом репозитории.
  projects: [
    {
      jiraProject: 'NHQ',
      lines: ['hq', 'dev'],
      branchTemplate: '{key}-{line}',
      repos: [
        { name: 'hq', gitlab: 'hq/hq', path: '', bases: { hq: 'hq', dev: 'dev' }, testCommand: '', defaultOn: true },
        { name: 'hq.tests', gitlab: 'hq/hq.tests', path: '', bases: { hq: 'hq', dev: 'main' }, testCommand: 'dotnet test', defaultOn: true },
      ],
    },
  ],
  dev: {
    worktreesDir: '', // папка задач: рабочая папка агента и (если не inClone) worktree репозиториев
    worktreesInClone: false, // true — worktree разработки внутри клона, .claude/worktrees/<KEY>-<линия>
    claudePath: 'claude',
    model: '',
    effort: '', // усилие Claude для разработки; пусто — по умолчанию Claude Code
    conflictModel: 'sonnet', // разрешение конфликтов — отдельная короткая сессия на модели подешевле
    conflictEffort: 'medium',
    summaryModel: 'haiku',
    permissionMode: 'acceptEdits', // + permissions.allow из ~/.claude/settings.json; пусто — режим как в Claude Code (если там «спрашивать», агент без окна получит отказ)
    permissionModeV: 3,
    allowedTools: 'Bash(git:*) Bash(glab:*) Bash(dotnet:*) Bash(npm:*) Bash(npx:*) Bash(node:*) Bash(yarn:*) Bash(pnpm:*)',
    extraInstructions: '',
  },
  pollMinutes: 3,
  // Оформление: theme — system | light | dark. Тексты о разработчике всегда нейтральные, без рода.
  ui: { theme: 'system' },
};

function dir() { return app.getPath('userData'); }
function file(name) { return path.join(dir(), name); }

function readJson(name, fallback) {
  try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { return fallback; }
}
function writeJson(name, data) {
  fs.mkdirSync(dir(), { recursive: true });
  const tmp = file(name) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file(name));
}

function merge(def, val) {
  if (Array.isArray(def)) return Array.isArray(val) ? val : def;
  if (def && typeof def === 'object') {
    const out = { ...def };
    for (const k of Object.keys(val || {})) out[k] = k in def ? merge(def[k], val[k]) : val[k];
    return out;
  }
  return val === undefined ? def : val;
}

function getSettings() {
  const saved = readJson('settings.json', {});
  const s = merge(DEFAULTS, saved);
  // 0.1.30–0.1.32 (v2) переводили acceptEdits на «как в Claude Code»: у кого в Claude Code режим «спрашивать», агенту без окна
  // подтверждения отказывали в правке файлов и командах. v3 возвращает acceptEdits.
  if (saved.dev?.permissionModeV !== 3) {
    if (!s.dev.permissionMode) s.dev.permissionMode = 'acceptEdits';
    s.dev.permissionModeV = 3;
  }
  delete s.slack; // настройки старой ленты Slack; ключ в settings.json игнорируется
  if (!s.dev.worktreesDir) s.dev.worktreesDir = require('./logic.cjs').defaultWorktreesDir({ home: app.getPath('home'), hasD: process.platform === 'win32' && fs.existsSync('D:\\') });
  if (!s.review.reposDir) {
    // по умолчанию — папка, где лежит клон первого репозитория проекта (D:\source\repos\SalesCentral → D:\source\repos)
    const first = s.projects.flatMap((p) => p.repos).find((r) => r.path)?.path;
    s.review.reposDir = first ? path.dirname(first) : path.join(app.getPath('home'), 'source', 'repos');
  }
  return s;
}
function setSettings(s) { writeJson('settings.json', s); return getSettings(); }

// Токен Jira хранится зашифрованным через DPAPI (safeStorage), не в settings.json
function setSecret(name, value) {
  const secrets = readJson('secrets.json', {});
  if (!value) delete secrets[name];
  else if (safeStorage.isEncryptionAvailable()) secrets[name] = { enc: safeStorage.encryptString(value).toString('base64') };
  else secrets[name] = { plain: value };
  writeJson('secrets.json', secrets);
}
function getSecret(name) {
  const v = readJson('secrets.json', {})[name];
  if (!v) return '';
  if (v.enc) return safeStorage.decryptString(Buffer.from(v.enc, 'base64'));
  return v.plain || '';
}
function hasSecret(name) { return !!readJson('secrets.json', {})[name]; }

// Произвольное состояние: просмотренные MR, история запусков
function getState(name, fallback) { return readJson(`${name}.json`, fallback); }
function setState(name, data) { writeJson(`${name}.json`, data); }

module.exports = { getSettings, setSettings, setSecret, getSecret, hasSecret, getState, setState, DEFAULTS };

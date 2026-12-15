// Анализ Open-задач: какие можно разрабатывать параллельно (волны), а какие конфликтуют или зависят друг от друга.
// Claude работает в репозитории только на чтение (Read/Grep/Glob/git log), код не меняет.
const { spawn } = require('child_process');
const store = require('./store.cjs');
const jira = require('./jira.cjs');
const data = require('./data.cjs');
const { quoteCmdArg, parsePlan, projectForIssue } = require('./logic.cjs');
const timelog = require('./timelog.cjs');

const isWin = process.platform === 'win32';
const TOOLS = 'Read,Grep,Glob,Bash(git log:*),Bash(git grep:*),Bash(git show:*),Bash(git ls-files:*)';
const DENY = 'Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch';

let state = { status: 'idle' }; // idle | running | done | failed
let child = null;

/** Мои задачи доски, до которых не дошла разработка: «Открыть»/к выполнению, без MR и не на ревью. */
function openTasks() {
  const b = data.getLastBoard();
  return (b?.issues || []).filter((i) => i.assignedToMe && i.statusCategory === 'new' && !i.level && !i.mrs.length
    && !/ready|testing|released/i.test(i.status || ''));
}

function buildPrompt(issues) {
  const L = [
    'Ты — техлид. Ниже задачи одного разработчика в статусе Open. Определи, какие из них можно разрабатывать ПАРАЛЛЕЛЬНО',
    '(каждая в своей ветке и своём git worktree, разными агентами одновременно), а какие лучше делать последовательно.',
    '',
    'Как анализировать:',
    '1. По каждой задаче найди в текущем репозитории, какой код она затронет: контроллеры, сервисы, представления, миграции, общие модели, сабмодули (Grep/Glob/Read, при необходимости git log). Достаточно основных мест, не читай весь проект.',
    '2. Задачи конфликтуют, если меняют одни и те же файлы или классы, одну схему БД / миграции, общий контракт (RabbitMQ, API), или одна зависит от результата другой (связи в Jira, «после», «blocks»).',
    '3. Разложи задачи на волны: в волне 1 — всё, что можно начать одновременно сейчас; в следующих — то, что конфликтует с предыдущими или зависит от них. Каждая задача — ровно в одной волне.',
    '4. Уровень и модель для реализации каждой задачи: прочитай master/.agents/process/routing-policy.md, master/.agents/process/models.md и master/.agents/project/models-binding.md.',
    '   Определи уровень L0–L4 (любой триггер из master/.agents/project/escalation-triggers.md → L3+) и выбери модель для разработки по матрице Role × Level: L0–L2 обычно "sonnet", L3+ и пересчёты/исторические данные — "opus". Только значения "sonnet" | "opus" | "haiku".',
    '5. Готовность (Definition of Ready): цель и ожидаемое поведение понятны настолько, чтобы написать тест; критерии приёмки есть или однозначно следуют из описания и свежих комментариев;',
    '   нет противоречий; нет ожидающего решения бизнеса («согласовать с бизнесом какой вариант», TBD, несколько вариантов без выбранного); блокирующие связи закрыты; код задачи лежит в этом репозитории; не нужны недоступные данные или доступы.',
    '   Всё, что мешает начать разработку без угадывания, — в "questions" этой задачи (конкретные вопросы человеку). Мелкие пробелы, где разумное допущение очевидно, вопросами не считай.',
    '6. Ничего не меняй в репозитории — только чтение.',
    '',
    'Ответ — ТОЛЬКО JSON в блоке ```json, без текста вокруг, тексты по-русски:',
    '```json',
    '{"waves":[{"tasks":["KEY-1","KEY-2"],"reason":"почему их можно делать вместе"}],',
    ' "tasks":{"KEY-1":{"summary":"что сделать, одной фразой","areas":["Класс или путь", "..."],"size":"S|M|L","risk":"на что обратить внимание",',
    '   "level":"L2","model":"sonnet","modelReason":"почему эта модель","questions":["вопрос, без ответа на который нельзя начинать"]}},',
    ' "conflicts":[{"tasks":["KEY-1","KEY-3"],"reason":"что именно пересекается"}],',
    ' "notes":"общие замечания"}',
    '```',
    '',
    '## Задачи',
  ];
  for (const it of issues) {
    const f = it.fields || {};
    L.push('', `### ${it.key} · ${f.issuetype?.name || ''} · ${f.priority?.name || ''}`, f.summary || '');
    if (f.parent) L.push(`Родитель: ${f.parent.key} ${f.parent.fields?.summary || ''}`);
    const links = (f.issuelinks || []).map((l) => {
      const o = l.outwardIssue || l.inwardIssue;
      return o ? `${l.outwardIssue ? l.type?.outward : l.type?.inward} ${o.key}` : null;
    }).filter(Boolean);
    if (links.length) L.push(`Связи: ${links.join('; ')}`);
    L.push(String(f.description || '(без описания)').slice(0, 3000));
    const comments = (f.comment?.comments || []).slice(-3);
    if (comments.length) L.push('Комментарии:', ...comments.map((c) => `- ${c.author?.displayName}: ${String(c.body || '').slice(0, 600)}`));
  }
  return L.join('\n');
}

function runClaude(prompt, cwd, model) {
  const dev = store.getSettings().dev;
  const args = ['-p', '--output-format', 'json', '--permission-mode', 'default', '--allowedTools', TOOLS, '--disallowedTools', DENY];
  // своя модель анализа; пусто — модель по умолчанию из настроек Claude Code
  if (model) args.push('--model', model);
  return new Promise((resolve, reject) => {
    child = isWin
      ? spawn([quoteCmdArg(dev.claudePath || 'claude'), ...args.map(quoteCmdArg)].join(' '), { cwd, shell: true, windowsHide: true })
      : spawn(dev.claudePath || 'claude', args, { cwd });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-3000); });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.on('close', (code) => {
      child = null;
      try {
        const j = JSON.parse(out.trim().split('\n').pop());
        if (j.is_error) return reject(new Error(j.result || 'Claude вернул ошибку'));
        resolve({ text: String(j.result || ''), costUsd: j.total_cost_usd || 0 });
      } catch {
        reject(new Error(code === null ? 'Анализ остановлен' : (err || out || 'Пустой ответ Claude').trim().slice(0, 400)));
      }
    });
  });
}

/**
 * Запустить анализ. onUpdate(state) вызывается при каждом изменении.
 * runner нужен, чтобы найти локальный клон репозитория проекта (с учётом сабмодулей).
 */
async function analyze(runner, onUpdate, model = '') {
  if (state.status === 'running') return state;
  const tasks = openTasks();
  if (!tasks.length) throw new Error('Нет твоих задач в статусе Open без MR — анализировать нечего');
  state = { status: 'running', startedAt: Date.now(), keys: tasks.map((t) => t.key), model };
  onUpdate(state);
  (async () => {
    const project = projectForIssue(store.getSettings().projects, tasks[0].key);
    if (!project?.repos?.length) throw new Error('Проект не описан в Настройки → Проекты');
    const cwd = await runner.resolveRepoPath(project.repos[0]);
    const issues = [];
    for (const t of tasks) issues.push(await jira.getIssue(t.key));
    const t0 = Date.now();
    let r;
    try { r = await runClaude(buildPrompt(issues), cwd, model); }
    finally {
      // время анализа — Research, поровну на разобранные задачи
      const per = (Date.now() - t0) / tasks.length;
      try { for (const t of tasks) timelog.add(t.key, 'research', per, t0); } catch { /* не критично */ }
    }
    const plan = parsePlan(r.text, tasks.map((t) => t.key));
    const info = Object.fromEntries(tasks.map((t) => [t.key, { summary: t.summary, priority: t.priority, type: t.type, time: t.time?.label }]));
    state = { status: 'done', startedAt: state.startedAt, finishedAt: Date.now(), costUsd: r.costUsd, plan, info, keys: tasks.map((t) => t.key), model };
    store.setState('openAnalysis', state);
    onUpdate(state);
  })().catch((e) => {
    state = { status: 'failed', error: e.message, startedAt: state.startedAt, finishedAt: Date.now() };
    onUpdate(state);
  });
  return state;
}

function stop() {
  if (!child) return;
  // на Windows claude запущен через cmd — гасим всё дерево процессов
  if (isWin) require('child_process').execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else child.kill('SIGTERM');
}

function get() {
  if (state.status === 'idle') {
    const saved = store.getState('openAnalysis', null);
    if (saved) state = saved;
  }
  return { ...state, open: openTasks().map((t) => t.key) };
}

module.exports = { analyze, get, stop, openTasks, buildPrompt };

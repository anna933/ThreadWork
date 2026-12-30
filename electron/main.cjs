const { app, BrowserWindow, ipcMain, shell, dialog, Notification, clipboard, nativeImage, nativeTheme } = require('electron');

/** Тема: system | light | dark. nativeTheme переключает prefers-color-scheme в окне, рамку и полосы прокрутки. */
function applyTheme(theme) {
  nativeTheme.themeSource = ['light', 'dark'].includes(theme) ? theme : 'system';
  if (win && !win.isDestroyed()) win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1d2125' : '#ffffff');
}
const path = require('path');
const fs = require('fs');
// PATH от запустившего процесса может быть старым (установщик, терминал) — дополнить из Windows до первых вызовов glab/git
require('./envpath.cjs').refreshPath();
const store = require('./store.cjs');
const jira = require('./jira.cjs');
const gitlab = require('./gitlab.cjs');
const data = require('./data.cjs');
const summary = require('./summary.cjs');
const daily = require('./daily.cjs');
const usage = require('./usage.cjs');
const planner = require('./planner.cjs');
const tempo = require('./tempo.cjs');
const timelog = require('./timelog.cjs');
const slack = require('./slack.cjs');
require('./dialogs.cjs').registerDialogs();
const { projectForIssue, matchSlackUser, planWaits } = require('./logic.cjs');
const { DevRunner } = require('./devrunner.cjs');
const { parseDuration, fmtDuration, localTime, localDate, datesBetween, buildTimesheet } = require('./logic.cjs');

let win = null;
let runner = null;
const timers = [];

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function notify(title, body, nav) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body: String(body || '').slice(0, 250), silent: false });
  n.on('click', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    if (nav) send('nav', nav);
  });
  n.show();
}

// ---------- Значок «Claude ждёт ответа» на иконке в панели задач ----------
let badgeIcon = null;
function redDot() {
  if (badgeIcon) return badgeIcon;
  const S = 16;
  const buf = Buffer.alloc(S * S * 4);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const d = Math.hypot(x + 0.5 - S / 2, y + 0.5 - S / 2);
    const a = Math.max(0, Math.min(1, 7.5 - d));
    const ring = d > 6 ? 1 : 0; // светлая обводка, чтобы точка читалась на тёмной панели
    const o = (y * S + x) * 4;
    buf[o] = ring ? 255 : 0x3c;      // B
    buf[o + 1] = ring ? 255 : 0x39;  // G
    buf[o + 2] = ring ? 255 : 0xe0;  // R
    buf[o + 3] = Math.round(a * 255);
  }
  badgeIcon = nativeImage.createFromBitmap(buf, { width: S, height: S });
  return badgeIcon;
}
let lastWaiting = 0;
function updateBadge() {
  if (!win || win.isDestroyed()) return;
  const waiting = runner.list().filter((r) => r.needsAnswer || (r.approvalAsks || []).some((a) => a.state === 'ask')
    || (r.permissionAsks || []).some((a) => a.state === 'ask')
    || (r.findingAsks || []).some((a) => a.state === 'ask') || planWaits(r)).length;
  win.setOverlayIcon(waiting ? redDot() : null, waiting ? `Claude ждёт ответа: ${waiting}` : '');
  app.setBadgeCount(waiting); // macOS / Linux; на Windows — overlay выше
  if (waiting > lastWaiting && !win.isFocused()) win.flashFrame(true);
  if (!waiting) win.flashFrame(false);
  lastWaiting = waiting;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1480, height: 920, minWidth: 1000, minHeight: 640,
    title: 'ThreadWork', backgroundColor: nativeTheme.shouldUseDarkColors ? '#1d2125' : '#ffffff', icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  if (process.env.VITE_DEV_SERVER_URL) win.loadURL(process.env.VITE_DEV_SERVER_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
}

// ---------- Опрос и уведомления ----------
let polling = { board: false, reviews: false };
// запрос обновления, пришедший во время обновления, не теряем: повторяем сразу после него
// (иначе второй апрув подряд оставался «решено, апрувнуть?» до следующего опроса)
const again = { board: false, reviews: false };

async function refreshBoard() {
  if (polling.board) { again.board = true; return; }
  polling.board = true;
  try {
    const b = await data.loadBoard(runner.agentSecondsByKey());
    send('board', { ok: true, data: b });
    // Мои MR, у которых только что появился конфликт
    const seen = new Set(store.getState('seenConflicts', []));
    for (const i of b.issues) for (const m of i.mrs) {
      if (m.mine && m.blockers.some((x) => x.code === 'conflict') && !seen.has(m.id)) {
        seen.add(m.id);
        notify(`Конфликт: ${m.ref}`, `${i.key} ${i.summary} — конфликт с ${m.target_branch}`, { tab: 'board', key: i.key });
      }
    }
    store.setState('seenConflicts', [...seen].slice(-1000));
  } catch (e) {
    send('board', { ok: false, error: e.message });
  } finally {
    polling.board = false;
    if (again.board) { again.board = false; setImmediate(refreshBoard); }
  }
}

let firstReviews = true;
async function refreshReviews() {
  if (polling.reviews) { again.reviews = true; return; }
  polling.reviews = true;
  try {
    const r = await data.loadReviews();
    // апрув уже стоит (поставлен в GitLab или в другом чате) — вопрос о нём больше не висит
    const approved = r.items.flatMap((i) => i.mrs).filter((m) => m.review?.approved);
    if (approved.reduce((n, m) => n + runner.closeApprovalAsks(m.url, 'approved', `Апрув на ${m.ref} уже стоит в GitLab — вопрос закрыт`), 0)) updateBadge();
    send('reviews', { ok: true, data: r });
    if (!firstReviews) for (const m of r.fresh.slice(0, 5)) notify(`Новый MR на ревью: ${m.ref}`, `${m.key} ${m.summary} · ${m.authorName}`, { tab: 'reviews' });
    firstReviews = false;
  } catch (e) {
    send('reviews', { ok: false, error: e.message });
  } finally {
    polling.reviews = false;
    if (again.reviews) { again.reviews = false; setImmediate(refreshReviews); }
  }
}

// Отчёт к дейлику: проверка раз в минуту; если в 7:00 приложение было закрыто — соберётся при запуске
async function runDaily(manual = false) {
  try {
    send('daily', { ok: true, busy: true });
    if (!data.getLastBoard()) await refreshBoard(); // для блока «Сейчас в работе»
    const report = await daily.generate(runner, { manual });
    send('daily', { ok: true, data: daily.list() });
    if (!manual) notify('Отчёт для дейлика готов', report.markdown.split('\n').find((l) => l.startsWith('- ')) || 'Открой вкладку «Дейлик»', { tab: 'daily' });
    return report;
  } catch (e) {
    send('daily', { ok: false, error: e.message, data: daily.list() });
    if (!manual) notify('Отчёт для дейлика не собрался', e.message, { tab: 'daily' });
    throw e;
  }
}
function checkDaily() { if (daily.due()) runDaily(false).catch(() => {}); }

// Лимиты Claude: раз в 5 минут и после каждого запуска агента; предупреждение, когда сессия переваливает за 90%
let warnedSession = '';
async function refreshUsage(maxAgeMs = 0) {
  try {
    const u = await usage.get(maxAgeMs);
    send('usage', { ok: true, data: u });
    const s = u.limits.find((x) => x.key === 'session');
    if (s && s.used >= 90 && warnedSession !== s.resets) {
      warnedSession = s.resets;
      notify(`Лимит сессии Claude: ${s.used}%`, `Осталось ${s.left}% · сброс ${s.resets}`, { tab: 'usage' });
    }
    return u;
  } catch (e) {
    send('usage', { ok: false, error: e.message, auth: require('./logic.cjs').isAuthError(e.message) });
    throw e;
  }
}

function startPolling() {
  for (const t of timers.splice(0)) clearInterval(t);
  const mins = Math.max(1, Number(store.getSettings().pollMinutes) || 3);
  timers.push(setInterval(() => { refreshBoard(); refreshReviews(); }, mins * 60000));
  timers.push(setInterval(checkDaily, 60000));
  timers.push(setInterval(() => refreshUsage().catch(() => {}), 5 * 60000));
}

// ---------- IPC ----------
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; } catch (e) { return { ok: false, error: e.message }; }
  });
}

function registerIpc() {
  handle('settings:get', () => ({ settings: store.getSettings(), hasJiraToken: store.hasSecret('jiraToken'), hasTempoToken: store.hasSecret('tempoToken'), hasSlackToken: slack.hasToken() }));
  handle('settings:set', (s) => { const r = store.setSettings(s); applyTheme(r.ui?.theme); jira.reset(); gitlab.reset(); startPolling(); return r; });
  handle('theme:set', (theme) => { applyTheme(theme); return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'; }); // предпросмотр до сохранения
  handle('secret:set', (name, value) => {
    if (!['jiraToken', 'tempoToken', slack.SECRET].includes(name)) throw new Error('Неизвестный секрет');
    store.setSecret(name, value);
    jira.reset(); tempo.reset(); slack.reset();
    return true;
  });
  handle('check:jira', async () => { jira.reset(); const m = await jira.myself(); return `${m.displayName} (${m.emailAddress || m.accountId})`; });
  handle('check:gitlab', async () => { gitlab.reset(); const u = await gitlab.me(); return `${u.name} (@${u.username})`; });
  handle('check:tempo', () => tempo.check());
  handle('check:slack', () => slack.check());
  // Окно «Ревьюеру в Slack»: список людей и кто из них ревьюер; без токена — только текст для копирования
  handle('slack:recipients', async (reviewer) => {
    if (!slack.hasToken()) return { configured: false, people: [], userId: '' };
    const people = await slack.listUsers();
    const savedId = store.getState('slackUsers', {})[reviewer?.id];
    const email = reviewer?.id && !savedId ? await jira.userEmail(reviewer.id).catch(() => '') : '';
    return { configured: true, people: people.map(({ id, name }) => ({ id, name })), userId: matchSlackUser(people, { savedId, email, name: reviewer?.name }) };
  });
  handle('slack:send', async (userId, text, reviewerId) => {
    await slack.sendDirect(userId, text);
    if (reviewerId) store.setState('slackUsers', { ...store.getState('slackUsers', {}), [reviewerId]: userId });
    return true;
  });
  handle('jira:boards', () => jira.listBoards());

  // Время Claude → Tempo: накопленное по запускам и ручные записи; списывается только по кнопке
  handle('time:list', () => timelog.list());
  // чья задача: исполнитель в Jira — я или нет (на вкладке «Время» видно, в свою ли задачу списываю)
  handle('time:owners', async (keys) => {
    const list = [...new Set((keys || []).filter((k) => /^[A-Z][A-Z0-9]+-\d+$/.test(k)))].slice(0, 200);
    if (!list.length) return {};
    const me = await jira.myself();
    // JQL падает целиком, если хоть одного ключа нет (удалена, нет доступа) — тогда по одному
    const issues = await jira.searchJql(`key in (${list.join(',')})`, 200)
      .catch(() => Promise.all(list.map((k) => jira.searchJql(`key = ${k}`, 1).catch(() => []))).then((x) => x.flat()));
    const out = {};
    for (const i of issues) {
      const a = i.fields?.assignee;
      const tt = i.fields?.timetracking || {};
      out[i.key] = { mine: !!a && a.accountId === me.accountId, assignee: a?.displayName || '', summary: i.fields?.summary || '', est: tt.originalEstimateSeconds || 0, spent: tt.timeSpentSeconds || 0 };
    }
    return out;
  });
  // день до нормы: норма по графику Tempo, мои записи Tempo за день и оценка задач дня (расчёт добивки — planDayFill в интерфейсе)
  handle('time:day', async (date, keys) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error('дата должна быть в формате ГГГГ-ММ-ДД');
    const me = await jira.myself();
    const fallback = Math.round((Number(store.getSettings().tempo?.dayHours) || 8) * 3600);
    const [sched, logs] = await Promise.all([
      tempo.daySchedule(me.accountId, date).catch(() => null),
      tempo.myWorklogs(me.accountId, date),
    ]);
    const ids = [...new Set(logs.map((w) => w.issueId).filter((x) => /^\d+$/.test(x)))];
    const ks = [...new Set((keys || []).filter((k) => /^[A-Z][A-Z0-9]+-\d+$/.test(k)))];
    const service = String(store.getSettings().tempo?.fillKey || '').trim().toUpperCase();
    if (/^[A-Z][A-Z0-9]+-\d+$/.test(service) && !ks.includes(service)) ks.push(service);
    const parts = [ids.length && `id in (${ids.join(',')})`, ks.length && `key in (${ks.join(',')})`].filter(Boolean);
    const issues = !parts.length ? [] : await jira.searchJql(parts.join(' OR '), 300).catch(() => Promise.all([
      ...ids.map((x) => jira.searchJql(`id = ${x}`, 1).catch(() => [])),
      ...ks.map((k) => jira.searchJql(`key = ${k}`, 1).catch(() => [])),
    ]).then((x) => x.flat()));
    const tasks = {};
    const keyOf = {};
    for (const i of issues) {
      keyOf[String(i.id)] = i.key;
      const tt = i.fields?.timetracking || {};
      tasks[i.key] = { mine: i.fields?.assignee?.accountId === me.accountId, summary: i.fields?.summary || '', est: tt.originalEstimateSeconds || 0, spent: tt.timeSpentSeconds || 0 };
    }
    const loggedMin = {};
    for (const w of logs) { const k = keyOf[w.issueId] || `#${w.issueId}`; loggedMin[k] = (loggedMin[k] || 0) + w.seconds / 60; }
    for (const k of Object.keys(loggedMin)) loggedMin[k] = Math.round(loggedMin[k]);
    return { date, normMin: Math.round((sched ? sched.seconds : fallback) / 60), normSource: sched ? 'tempo' : 'settings', dayType: sched?.type || '', loggedMin, tasks, serviceKey: /^[A-Z][A-Z0-9]+-\d+$/.test(service) ? service : '' };
  });
  // табель как в Tempo: мои записи за период по задачам и дням, норма по графику и недобор (buildTimesheet в logic.cjs)
  handle('time:sheet', async (from, to) => {
    if (![from, to].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '')) || from > to) throw new Error('период должен быть в формате ГГГГ-ММ-ДД');
    const me = await jira.myself();
    const [sched, logs, claudeAttr] = await Promise.all([
      tempo.scheduleRange(me.accountId, from, to).catch(() => null),
      tempo.myWorklogsRange(me.accountId, from, to),
      tempo.claudeAttribute().catch(() => null),
    ]);
    const ids = [...new Set(logs.map((w) => String(w.issue?.id || '')).filter((x) => /^\d+$/.test(x)))];
    const issues = {};
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const found = await jira.searchJql(`id in (${chunk.join(',')})`, 100)
        .catch(() => Promise.all(chunk.map((x) => jira.searchJql(`id = ${x}`, 1).catch(() => []))).then((x) => x.flat()));
      for (const it of found) issues[String(it.id)] = { key: it.key, summary: it.fields?.summary || '' };
    }
    const fallbackSec = Math.round((Number(store.getSettings().tempo?.dayHours) || 8) * 3600);
    const sheet = buildTimesheet({ dates: datesBetween(from, to), schedule: sched, worklogs: logs, issues, claudeAttr, fallbackSec, today: localDate(Date.now()) });
    return { from, to, normSource: sched ? 'tempo' : 'settings', ...sheet };
  });
  handle('time:kinds', () => tempo.activities());
  handle('time:remove', (ids) => { timelog.remove(ids || []); return timelog.list(); });
  async function logTime(items) {
    const me = await jira.myself();
    const ids = {};
    const done = [];
    const errors = [];
    for (const it of items || []) {
      try {
        const minutes = Number(it.minutes);
        if (!(minutes >= 1)) throw new Error('меньше минуты — Tempo не примет');
        if (!/^[A-Z][A-Z0-9]+-\d+$/.test(it.key || '')) throw new Error(`не похоже на ключ задачи: «${it.key || ''}»`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(it.date || '')) throw new Error('дата должна быть в формате ГГГГ-ММ-ДД');
        ids[it.key] ||= (await jira.getIssue(it.key)).id;
        const p = it.pendingId ? timelog.get(it.pendingId) : null;
        const w = await tempo.addWorklog({
          issueId: ids[it.key], accountId: me.accountId, seconds: minutes * 60, date: it.date,
          startTime: p ? localTime(p.firstAt) : (it.startTime || '09:00:00'),
          description: it.description, activity: it.activity,
        });
        timelog.markLogged({ pendingId: it.pendingId || null, pendingMs: Number(it.pendingMs) || 0, key: it.key, date: it.date, activity: it.activity, activityLabel: it.activityLabel || '', seconds: minutes * 60, description: it.description || '', tempoId: w?.tempoWorklogId || null, merged: !!w?.merged, manual: !it.pendingId });
        done.push(`${it.key} ${minutes} мин${w?.merged ? ' (дописано к записи за эту дату)' : ''}`);
      } catch (e) { errors.push(`${it.key || '?'}: ${e.message}`); }
    }
    if (done.length) refreshBoard();
    return { done, errors, list: timelog.list() };
  }
  handle('time:log', logTime);

  handle('refresh', async (what) => {
    if (!what || what === 'board') await refreshBoard();
    if (!what || what === 'reviews') await refreshReviews();
    return true;
  });

  handle('issue:summary', (key, lang, force) => summary.summarize(key, lang, force));
  handle('issue:transitions', (key) => jira.transitions(key));
  handle('issue:transition', async (key, id, form = [], values = {}) => {
    const logic = require('./logic.cjs');
    const missing = logic.transitionMissing(form, values);
    if (missing.length) throw new Error('Заполните: ' + missing.join(', '));
    await jira.doTransition(key, id, logic.transitionFieldsPayload(form, values));
    refreshBoard();
    return true;
  });
  handle('issue:setReviewers', async (key, picks) => {
    await jira.setReviewers(key, picks || {});
    refreshBoard();
    refreshReviews();
    return true;
  });
  handle('jira:searchUsers', (query) => jira.searchUsers(query));
  handle('issue:worklog', async (key, text, comment, activity, activityLabel) => {
    const sec = parseDuration(text);
    if (!sec) throw new Error('Не понял время: введите, например, 1h 30m или 2ч');
    // с видом работы — в Tempo с атрибутом (как ручное списание); без него — обычный ворклог Jira
    if (activity) {
      const r = await logTime([{ key, date: localDate(Date.now()), activity, activityLabel: activityLabel || '', minutes: Math.max(1, Math.round(sec / 60)), description: comment || '' }]);
      if (r.errors.length) throw new Error(r.errors.map((e) => e.replace(/^[A-Z0-9]+-\d+: /, '')).join('; '));
      return `Списано в Tempo ${fmtDuration(sec)}${activityLabel ? ` · ${activityLabel}` : ''}${/дописано/.test(r.done[0] || '') ? ' (дописано к записи за сегодня)' : ''}`;
    }
    await jira.addWorklog(key, sec, comment);
    refreshBoard();
    return `Залогировано ${fmtDuration(sec)}`;
  });

  handle('dev:list', () => runner.list().map((r) => runner.summary(r)));
  handle('dev:log', (id) => runner.fullLog(id));
  // «В разработку» — только по плану задачи: без него (или с открытыми вопросами) не запускаем
  handle('dev:findPlan', (key) => runner.findPlan(key));
  handle('dev:startTask', async (key, lines, repos, summary) => {
    const busy = require('./logic.cjs').devBusy(runner.list().filter((r) => r.key === key));
    if (busy) throw new Error(busy);
    const plan = await runner.findPlan(key);
    if (!plan.ok) throw new Error(plan.message);
    return runner.startTask(key, lines, repos, summary, { plan });
  });
  handle('dev:startPlan', (key, summary, line) => runner.startPlan(key, summary, line));
  handle('dev:suggestPlanLine', (key) => runner.suggestLine(key));
  handle('dev:suggestLine', (key) => runner.suggestLine(key, true));
  handle('dev:publishPlan', async (id, yes, mode) => { const res = await runner.publishPlan(id, !!yes, mode); updateBadge(); return res; });
  handle('dev:conflict', (mr) => runner.resolveConflict(mr));
  handle('dev:threads', (mr, threads, conflict) => runner.fixThreads(mr, threads, conflict));
  handle('dev:review', (key, summary, mrs, model, self, effort) => runner.startReview(key, summary, mrs, model, self, effort));
  handle('dev:fixReview', (key, summary, items) => runner.fixReview(key, summary, items));
  handle('dev:decideFindings', (id, ref, indices) => { const res = runner.decideFindings(id, ref, indices); updateBadge(); return res; });
  handle('dev:approve', async (id, ref, yes) => {
    const ask = await runner.answerApproval(id, ref, !!yes);
    updateBadge();
    if (yes) { refreshReviews(); refreshBoard(); }
    return ask;
  });
  handle('dev:reviewSession', (id, ref) => runner.selectReviewSession(id, ref));
  handle('dev:continue', (id, msg, files) => runner.continue(id, msg, files));
  handle('cc:sessions', () => require('./ccsessions.cjs').list(new Set(runner.list().map((r) => r.sessionId).filter(Boolean))));
  handle('cc:models', () => {
    const home = require('os').homedir();
    const read = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; } };
    return require('./logic.cjs').modelCatalog(read(path.join(home, '.claude.json')), read(path.join(home, '.claude', 'settings.json')));
  });
  handle('cc:skills', (id) => runner.skillList(id));
  handle('cc:attach', (sessionId, key, title) => runner.attachSession(sessionId, key, title));
  handle('dev:stop', (id) => runner.stop(id));
  // ответ на запрос разрешения агента: allow (один раз) / always (до конца запуска) / forever (и в ~/.claude/settings.json) / deny
  handle('dev:permission', (id, askId, decision, message, rule, answers) => { const res = runner.decidePermission(id, askId, decision, message, rule, answers); updateBadge(); return res; });
  handle('dev:diff', (id) => runner.diff(id));
  handle('dev:terminal', (id) => runner.openTerminal(id));
  handle('claude:login', () => runner.openLogin());
  handle('dev:editor', (id) => runner.openEditor(id));
  handle('dev:pushMr', async (id) => {
    const r = runner.get(id);
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Push и создать MR', 'Отмена'], defaultId: 0, cancelId: 1,
      title: 'Push', message: `Запушить ветки ${r?.key} в origin и создать draft MR там, где его нет?`,
      detail: (r?.repos || []).map((x) => `${x.name}: ${x.branch} → ${x.base}`).join('\n'),
    });
    if (response !== 0) return null;
    const res = await runner.pushAndMr(id);
    refreshBoard();
    return res;
  });
  handle('dev:remove', async (id) => {
    const r = runner.get(id);
    // у ревью коллег и чатов без своих worktree (только план из чтения, подключённая сессия) удалять нечего
    if (r?.line === 'review' || (!r?.repos?.some((x) => !x.shared) && !r?.planRepos?.some((p) => p.worktree))) { await runner.remove(id); return true; }
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', buttons: ['Удалить', 'Отмена'], defaultId: 1, cancelId: 1,
      title: 'Удалить рабочую папку', message: `Удалить чат и worktree задачи ${r?.key}${r?.lines?.length ? ` (${r.lines.join(', ')})` : ''}?`,
      detail: 'Незакоммиченные изменения в этих папках пропадут. Ветки и коммиты останутся в репозиториях.',
    });
    if (response !== 0) return false;
    await runner.remove(id);
    return true;
  });

  handle('usage:get', (force) => refreshUsage(force ? 0 : 5 * 60000));

  // Анализ Open-задач на параллельность и запуск выбранных по подтверждению
  handle('plan:get', () => planner.get());
  handle('plan:analyze', (model) => planner.analyze(runner, (st) => {
    send('plan', st);
    if (st.status === 'done') notify('Анализ Open-задач готов', `${st.plan.waves[0]?.tasks.length || 0} задач можно начать параллельно — подтверди запуск в ThreadWork`, { tab: 'board', plan: true });
    if (st.status === 'failed') notify('Анализ Open-задач не удался', st.error, { tab: 'board', plan: true });
  }, model || ''));
  handle('plan:stop', () => planner.stop());
  handle('plan:start', (items) => {
    const started = [];
    const errors = [];
    for (const it of items) {
      try {
        const project = projectForIssue(store.getSettings().projects, it.key);
        if (!project) throw new Error('проект не описан в настройках');
        const repos = project.repos.filter((r) => r.defaultOn).map((r) => r.name);
        if (!repos.length) throw new Error('в проекте нет репозиториев «по умолчанию»');
        started.push(...runner.startTask(it.key, [it.line || project.lines[0]], repos, it.summary, { model: it.model || '', answers: it.answers || '' }));
      } catch (e) { errors.push(`${it.key}: ${e.message}`); }
    }
    return { started: started.map((r) => r.id), errors };
  });
  handle('daily:list', () => daily.list());
  handle('daily:run', async () => { await runDaily(true); return daily.list(); });
  handle('clipboard:write', (text) => { clipboard.writeText(String(text || '')); return true; });
  handle('notify:test', () => {
    if (!Notification.isSupported()) throw new Error('Уведомления не поддерживаются в этой системе');
    notify('ThreadWork', 'Уведомления работают. Так придёт сообщение о конце ревью, конфликте или новом MR.');
    return true;
  });
  handle('open:external', (url) => { if (/^https?:/.test(url)) shell.openExternal(url); return true; });
  handle('dialog:folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
}

app.setName('ThreadWork');

// Одно окно: второй запуск разворачивает уже открытое
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  });
  app.whenReady().then(start);
}

function start() {
  // Должен совпадать с build.appId: Windows показывает уведомления установленного приложения только по AUMID его ярлыка
  app.setAppUserModelId(app.isPackaged ? 'dev.netevia.threadwork' : process.execPath);
  runner = new DevRunner();
  runner.on('update', (r) => { send('dev:update', r); updateBadge(); });
  runner.on('removed', (id) => send('dev:removed', id));
  // агент ждёт разрешения — работа стоит, пока человек не ответит
  runner.on('permission', (r, a) => {
    notify(`Claude просит разрешение: ${r.key}`, `${a.title}${a.detail ? ': ' + a.detail.split('\n')[0].slice(0, 160) : ''}`, { tab: 'dev', id: r.id });
    updateBadge();
  });
  timelog.events.on('change', (l) => send('time', l));
  // Ревью: уведомление по каждому MR, если их несколько, и итог по задаче
  runner.on('reviewDone', (e) => {
    if (e.total < 2) return; // при одном MR хватит итогового
    const t = e.status === 'done' ? 'готово' : 'ошибка';
    notify(`Ревью ${e.ref} — ${t} (${e.index} из ${e.total})`, e.text, { tab: 'dev', id: e.run.id });
  });
  runner.on('finished', (r) => {
    const t = { done: 'готово', failed: 'ошибка', stopped: 'остановлено' }[r.status] || r.status;
    if (r.line === 'review' || ['review', 'publish'].includes(r.jobKind)) {
      const res = r.reviewResults || [];
      const body = res.length === 1
        ? res[0].text
        : res.map((x) => `${x.status === 'done' ? '✓' : '✗'} ${x.ref}`).join('  ') || r.error || '';
      const asks = (r.approvalAsks || []).filter((a) => a.state === 'ask');
      const fAsks = (r.findingAsks || []).filter((a) => a.state === 'ask');
      if (fAsks.length) {
        const n = fAsks.reduce((s, a) => s + a.findings.length, 0);
        notify(`Ревью ${r.key}: ${n} новых замечаний — реши, публиковать ли`, fAsks.map((a) => `${a.ref} (раунд ${a.round}): ${a.findings.length}`).join(' · '), { tab: 'dev', id: r.id });
      } else if (asks.length) {
        notify(`Ревью ${r.key}: замечаний больше нет`, `Поставить апрув на ${asks.map((a) => a.ref).join(', ')}? Ответь в ThreadWork.`, { tab: 'dev', id: r.id });
      } else {
        notify(`Ревью ${r.key} завершено — ${t}`, body, { tab: 'dev', id: r.id });
      }
      refreshReviews();
    } else if (r.jobKind === 'plan' && !r.needsAnswer && r.planAsk) {
      const a = r.planAsk;
      notify(a.state === 'published' ? `План ${r.key} опубликован в Jira` : `План ${r.key} готов — опубликовать в Jira?`,
        a.text.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.slice(0, 200) || '', { tab: 'dev', id: r.id });
    } else if (r.needsAnswer) {
      const q = r.questions || [];
      notify(`Claude ждёт ответа: ${r.key}${q.length > 1 ? ` (${q.length} вопроса)` : ''}`, q[0] || 'Открой запуск во вкладке «Разработка»', { tab: 'dev', id: r.id });
    } else {
      notify(`Claude: ${r.key} (${require('./logic.cjs').runJobLabel(r)}) — ${t}`, r.lastText || r.error || '', { tab: 'dev', id: r.id });
    }
    updateBadge();
    refreshBoard();
    refreshUsage().catch(() => {}); // агент потратил часть лимита
  });
  if (store.hasSecret('slackToken')) store.setSecret('slackToken', ''); // токен старой ленты Slack (search:read) не храним; отправка ревьюеру — slackUserToken
  registerIpc();
  applyTheme(store.getSettings().ui?.theme); // до создания окна, чтобы не мигало при запуске
  createWindow();
  win.on('focus', () => win.flashFrame(false));
  win.webContents.once('did-finish-load', updateBadge); // вопросы, оставшиеся с прошлого запуска приложения
  startPolling();
  win.webContents.once('did-finish-load', async () => {
    refreshReviews();
    refreshUsage().catch(() => {});
    await refreshBoard();
    checkDaily(); // приложение открыли после 7:00, а отчёта за сегодня нет
  });
}

app.on('window-all-closed', () => app.quit());

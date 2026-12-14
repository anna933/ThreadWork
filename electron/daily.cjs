// Отчёт к дейлику: что сделано с 7:00 прошлого рабочего дня (по Майами) — задачи, ревью для других, мержи, статусы.
const store = require('./store.cjs');
const jira = require('./jira.cjs');
const gitlab = require('./gitlab.cjs');
const data = require('./data.cjs');
const summary = require('./summary.cjs');
const L = require('./logic.cjs');

const MAX_REPORTS = 30;

function settings() {
  return { enabled: true, time: '07:00', timezone: 'Etc/GMT+5', weekdaysOnly: true, useClaude: true, ...(store.getSettings().daily || {}) };
}

const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
function fmt(ts, tz, withDay = true) {
  const p = L.zonedParts(ts, tz);
  const hm = `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
  return withDay ? `${WD[p.wd]} ${String(p.d).padStart(2, '0')}.${String(p.mo).padStart(2, '0')} ${hm}` : hm;
}

/** Аббревиатура пояса на момент ts: EST / EDT / UTC−5 … */
function tzName(ts, tz) {
  if (tz === 'Etc/GMT+5') return 'EST';
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(ts));
  return p.find((x) => x.type === 'timeZoneName')?.value || tz;
}

function hoursSince(ts) { return Math.max(1, Math.ceil((Date.now() - ts) / 3600000) + 1); }

/** Сбор фактов за окно [from, to]. */
async function collect(from, to, runner) {
  const s = store.getSettings();
  const inWin = (t) => { const x = typeof t === 'number' ? t : Date.parse(t); return x >= from && x <= to; };
  const [gMe, jMe] = await Promise.all([gitlab.me(), jira.myself()]);
  const me = gMe.username;
  const errors = [];

  const tasks = new Map();
  const task = (key) => {
    if (!tasks.has(key)) tasks.set(key, { key, summary: '', status: '', statusChanges: [], commits: [], worklogs: [], opened: [], merged: [], agent: [], selfFindings: 0, selfReviewed: [] });
    return tasks.get(key);
  };
  const reviews = new Map(); // MR других, где я что-то делала
  const merged = [];
  const statusChanges = [];

  // ---- GitLab: мои события ----
  const afterDate = new Date(from - 864e5).toISOString().slice(0, 10);
  const events = (await gitlab.events(afterDate).catch((e) => { errors.push(`GitLab: ${e.message}`); return []; })).filter((e) => inWin(e.created_at));
  const touched = new Map(); // projectId!iid → { approved, comments, findings, summary }
  const touch = (pid, iid) => {
    const k = `${pid}!${iid}`;
    if (!touched.has(k)) touched.set(k, { pid, iid, approved: false, comments: 0, findings: 0, summary: false, mergedByMe: false });
    return touched.get(k);
  };
  for (const e of events) {
    if (e.push_data && /pushed/.test(e.action_name)) {
      for (const key of L.extractKeys(e.push_data.ref)) {
        task(key).commits.push({ branch: e.push_data.ref, count: e.push_data.commit_count || 0, title: e.push_data.commit_title || '', at: e.created_at });
      }
    } else if (e.target_type === 'MergeRequest' && e.action_name === 'approved') {
      touch(e.project_id, e.target_iid).approved = true;
    } else if (e.target_type === 'MergeRequest' && e.action_name === 'accepted') {
      touch(e.project_id, e.target_iid).mergedByMe = true;
    } else if (e.note?.noteable_type === 'MergeRequest') {
      const t = touch(e.project_id, e.note.noteable_iid);
      const body = String(e.note.body || '').trim();
      if (/^mr-review\s+summary/i.test(body)) t.summary = true;
      else if (/^mr-review\s*\[/i.test(body)) t.findings++;
      else t.comments++;
    }
  }
  // кто автор MR: мой — это саморевью по моей задаче, чужой — ревью для коллеги
  await gitlab.mapLimit([...touched.values()], 6, async (t) => {
    const mr = await gitlab.mr(t.pid, t.iid);
    if (!mr) return;
    const ref = L.shortRef(mr);
    const keys = L.extractKeys(mr.title, mr.source_branch);
    if (mr.author?.username === me) {
      for (const key of keys) {
        const tk = task(key);
        tk.selfFindings += t.findings;
        if (t.summary || t.findings) tk.selfReviewed.push(ref);
      }
    } else {
      const k = keys[0] || ref;
      if (!reviews.has(k)) reviews.set(k, { key: keys[0] || '', title: mr.title, author: mr.author?.name, mrs: [] });
      reviews.get(k).mrs.push({ ref, url: mr.web_url, approved: t.approved, comments: t.comments, findings: t.findings, summary: t.summary, mergedByMe: t.mergedByMe });
    }
    if (t.mergedByMe) merged.push({ ref, title: mr.title, target: mr.target_branch, author: mr.author?.name, byMe: true });
  });

  // мои MR: открытые и слитые за период
  const mine = await gitlab.myMrsSince(new Date(from).toISOString()).catch((e) => { errors.push(`GitLab MR: ${e.message}`); return { created: [], merged: [] }; });
  for (const m of mine.created.filter((x) => inWin(x.created_at))) {
    for (const key of L.extractKeys(m.title, m.source_branch)) task(key).opened.push(L.shortRef(m));
  }
  for (const m of mine.merged.filter((x) => x.merged_at && inWin(x.merged_at))) {
    const ref = L.shortRef(m);
    for (const key of L.extractKeys(m.title, m.source_branch)) task(key).merged.push(`${ref} → ${m.target_branch}`);
    if (!merged.some((x) => x.ref === ref)) merged.push({ ref, title: m.title, target: m.target_branch, author: 'я', byMe: false });
  }

  // ---- Jira: смены статусов и ворклоги ----
  const h = hoursSince(from);
  try {
    const changed = await jira.searchJql(`status CHANGED AFTER -${h}h AND (assignee = currentUser() OR status CHANGED BY currentUser() AFTER -${h}h)`, 100);
    await gitlab.mapLimit(changed, 6, async (it) => {
      const tk = task(it.key);
      tk.summary = it.fields.summary;
      tk.status = it.fields.status?.name;
      tk.assignedToMe = it.fields.assignee?.accountId === jMe.accountId;
      for (const hst of await jira.changelog(it.key)) {
        if (!inWin(hst.created)) continue;
        for (const item of hst.items || []) {
          if (item.field !== 'status') continue;
          const ch = { key: it.key, from: item.fromString, to: item.toString, at: Date.parse(hst.created), by: hst.author?.displayName, byMe: hst.author?.accountId === jMe.accountId };
          tk.statusChanges.push(ch);
          statusChanges.push(ch);
        }
      }
    });
  } catch (e) { errors.push(`Jira (статусы): ${e.message}`); }
  try {
    // worklogDate — дата в поясе пользователя Jira; берём на день раньше, точное окно отсекаем по started
    const fromDate = new Date(from - 864e5).toISOString().slice(0, 10);
    const logged = await jira.searchJql(`worklogAuthor = currentUser() AND worklogDate >= "${fromDate}"`, 100);
    await gitlab.mapLimit(logged, 6, async (it) => {
      const tk = task(it.key);
      tk.summary ||= it.fields.summary;
      tk.status ||= it.fields.status?.name;
      for (const w of await jira.worklogs(it.key, from)) {
        if (w.author?.accountId !== jMe.accountId || !inWin(w.started)) continue;
        tk.worklogs.push({ seconds: w.timeSpentSeconds, comment: typeof w.comment === 'string' ? w.comment.trim() : '' });
      }
    });
  } catch (e) { errors.push(`Jira (ворклоги): ${e.message}`); }

  // ---- Запуски Claude из ThreadWork ----
  for (const r of runner.list()) {
    if (!r.finishedAt || !inWin(r.finishedAt) || (r.line === 'review' && !r.self)) continue;
    task(r.key).agent.push({ what: r.line === 'review' ? 'саморевью' : `разработка (${r.line})`, status: r.status });
  }

  // названия задач, которых нет в выборках Jira
  const missing = [...tasks.values()].filter((t) => !t.summary).map((t) => t.key);
  const extraKeys = [...reviews.values()].map((r) => r.key).filter(Boolean);
  const need = [...new Set([...missing, ...extraKeys])];
  const titles = {};
  if (need.length) {
    try {
      for (const it of await jira.searchJql(`key in (${need.join(',')})`, 200)) {
        titles[it.key] = { summary: it.fields.summary, status: it.fields.status?.name, mine: it.fields.assignee?.accountId === jMe.accountId };
      }
    } catch (e) { errors.push(`Jira (названия): ${e.message}`); }
  }
  for (const t of tasks.values()) {
    if (!t.summary && titles[t.key]) { t.summary = titles[t.key].summary; t.status = titles[t.key].status; }
  }
  for (const r of reviews.values()) if (r.key && titles[r.key]) r.title = titles[r.key].summary;

  // ---- Сейчас в работе (по последней загрузке доски) ----
  const board = data.getLastBoard();
  const inProgress = (board?.issues || [])
    .filter((i) => i.assignedToMe && i.statusCategory !== 'done' && !/ready for testing|released/i.test(i.status || ''))
    .filter((i) => i.statusCategory === 'indeterminate' || i.level || /ready to merge/i.test(i.status || ''))
    .map((i) => ({ key: i.key, summary: i.summary, status: i.status }));

  const myTasks = [...tasks.values()]
    .filter((t) => t.commits.length || t.worklogs.length || t.opened.length || t.merged.length || t.agent.length || t.selfReviewed.length
      || t.statusChanges.some((c) => c.byMe || t.assignedToMe))
    .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));

  return { me, from, to, myTasks, reviews: [...reviews.values()], merged, statusChanges: statusChanges.sort((a, b) => a.at - b.at), inProgress, errors, baseUrl: s.jira.baseUrl };
}

/** Markdown отчёта. */
function render(facts, tz) {
  const out = [];
  const gender = store.getSettings().ui?.gender || '';
  const link = (key) => key;
  out.push(`# Дейлик · ${fmt(facts.to, tz).split(' ').slice(0, 2).join(' ')}`);
  out.push(`_Период: ${fmt(facts.from, tz)} — ${fmt(facts.to, tz)} (${tzName(facts.to, tz)})_`);
  out.push('');
  out.push('## Мои задачи');
  if (!facts.myTasks.length) out.push('- активности по своим задачам не найдено');
  for (const t of facts.myTasks) {
    const st = t.statusChanges.length ? ` — ${t.statusChanges[0].from} → ${t.statusChanges[t.statusChanges.length - 1].to}` : t.status ? ` — ${t.status}` : '';
    out.push(`- **${link(t.key)}** ${t.summary || ''}${st}`);
    // пуш, где последний коммит — merge целевой ветки, приносит сотни чужих коммитов: считаем отдельно
    // «Merge branch 'hq' into …», «Merge origin/hq into …», «NHQ-6800 Merge hq.tests hq into …»
    const isMerge = (c) => /^merge\s/i.test(c.title || '') || /(^|\s)merge\s.+\sinto\s/i.test(c.title || '');
    const own = t.commits.filter((c) => !isMerge(c));
    const merges = t.commits.filter(isMerge);
    if (own.length) {
      const n = own.reduce((s, c) => s + (c.count || 1), 0);
      const branches = [...new Set(own.map((c) => c.branch))].join(', ');
      out.push(`  - ${n} ${plural(n, 'коммит', 'коммита', 'коммитов')} в ${branches} («${String(own[0].title).slice(0, 90)}»)`);
    }
    if (merges.length) {
      const branches = [...new Set(merges.map((c) => c.branch))].join(', ');
      out.push(`  - подтянута целевая ветка (merge) в ${branches}`);
    }
    if (t.worklogs.length) {
      const sec = t.worklogs.reduce((n, w) => n + w.seconds, 0);
      const comments = t.worklogs.map((w) => w.comment).filter(Boolean).join('; ');
      out.push(`  - залогировано ${L.fmtDuration(sec)}${comments ? `: ${comments.slice(0, 200)}` : ''}`);
    }
    if (t.opened.length) out.push(`  - открыт MR: ${t.opened.join(', ')}`);
    if (t.merged.length) out.push(`  - смержено: ${t.merged.join(', ')}`);
    if (t.selfReviewed.length) out.push(`  - саморевью (/mr-review): ${[...new Set(t.selfReviewed)].join(', ')}${t.selfFindings ? ` — ${t.selfFindings} ${plural(t.selfFindings, 'замечание', 'замечания', 'замечаний')}` : ''}`);
    if (t.agent.length) out.push(`  - Claude: ${t.agent.map((a) => `${a.what} — ${a.status === 'done' ? 'готово' : a.status}`).join('; ')}`);
  }
  out.push('');
  out.push('## Ревью для других');
  if (!facts.reviews.length) out.push('- не проводилось');
  for (const r of facts.reviews) {
    const mrs = r.mrs.map((m) => {
      const parts = [
        m.approved && 'апрув',
        m.findings && `${m.findings} ${plural(m.findings, 'замечание', 'замечания', 'замечаний')} mr-review`,
        m.comments && `${m.comments} ${plural(m.comments, 'комментарий', 'комментария', 'комментариев')}`,
        m.mergedByMe && L.byGender(gender, 'смержила', 'смержил', 'смержено мной'),
      ].filter(Boolean);
      return `${m.ref}${parts.length ? ` — ${parts.join(', ')}` : ''}`;
    }).join('; ');
    const title = String(r.title || '').replace(new RegExp(`^${r.key}[:\\s-]*`, 'i'), '');
    out.push(`- **${r.key || '—'}** ${title} (${r.author || '?'}): ${mrs}`);
  }
  out.push('');
  out.push('## Смержено');
  if (!facts.merged.length) out.push('- ничего');
  for (const m of facts.merged) out.push(`- ${m.ref} ${m.title} → ${m.target}${m.byMe ? ` (${L.byGender(gender, 'смержила я', 'смержил я', 'смержено мной')}, автор ${m.author})` : ''}`);
  out.push('');
  out.push('## Смена статусов');
  if (!facts.statusChanges.length) out.push('- не было');
  for (const c of facts.statusChanges) out.push(`- **${c.key}**: ${c.from} → ${c.to} (${fmt(c.at, tz)}${c.byMe ? '' : `, ${c.by}`})`);
  if (facts.inProgress.length) {
    out.push('');
    out.push('## Сейчас в работе');
    for (const i of facts.inProgress) out.push(`- **${i.key}** ${i.summary} — ${i.status}`);
  }
  if (facts.errors.length) {
    out.push('');
    out.push(`_Не всё удалось собрать: ${facts.errors.join('; ')}_`);
  }
  return out.join('\n');
}

async function shortVersion(markdown) {
  const gender = store.getSettings().ui?.gender || '';
  const voice = gender === 'f' ? 'от первого лица в женском роде («сделала», «отправила на ревью»)'
    : gender === 'm' ? 'от первого лица в мужском роде («сделал», «отправил на ревью»)'
      : 'безлично, без глаголов прошедшего времени с родом («готово», «отправлено на ревью»)';
  const prompt = [
    'Ниже — факты о работе разработчика за период до утреннего дейлика. Напиши «Кратко» для устного дейлика по-русски:',
    `3–6 пунктов, каждый одной строкой, ${voice}, с номерами задач: что сделано, что ушло на ревью / смержено / сменило статус, кому сделано ревью, что сейчас в работе.`,
    'Только факты из текста ниже, ничего не придумывай. Без вступления, только markdown-список.',
    '',
    markdown,
  ].join('\n');
  const r = await summary.runClaude(prompt, store.getSettings().dev.summaryModel || 'haiku');
  return r.text;
}

let running = null;

/** Собрать отчёт. manual — по кнопке (период до текущего момента, перезаписывает отчёт за сегодня). */
function generate(runner, { manual = false } = {}) {
  if (running) return running;
  running = (async () => {
    const d = settings();
    const w = L.dailyWindow(Date.now(), { tz: d.timezone, time: d.time, weekdaysOnly: d.weekdaysOnly });
    // период: с 7:00 прошлого рабочего дня до момента сборки (если приложение было закрыто в 7:00 — до запуска)
    const to = Date.now();
    const facts = await collect(w.from, to, runner);
    let markdown = render(facts, d.timezone);
    if (d.useClaude) {
      try {
        const short = await shortVersion(markdown);
        if (short) markdown = markdown.replace(/\n## Мои задачи/, `\n## Кратко\n${short}\n\n## Мои задачи`);
      } catch (e) {
        markdown += `\n\n_Краткую версию собрать не удалось: ${e.message}_`;
      }
    }
    const report = { date: w.date, createdAt: Date.now(), from: w.from, to, manual, markdown };
    const list = store.getState('dailyReports', []).filter((x) => x.date !== w.date);
    list.unshift(report);
    store.setState('dailyReports', list.slice(0, MAX_REPORTS));
    return report;
  })().finally(() => { running = null; });
  return running;
}

/** Пора ли собирать: рабочий день, уже 7:00 по Майами, отчёта за сегодня ещё нет. */
function due() {
  const d = settings();
  if (!d.enabled) return false;
  const w = L.dailyWindow(Date.now(), { tz: d.timezone, time: d.time, weekdaysOnly: d.weekdaysOnly });
  if (!w.isWorkday || Date.now() < w.due) return false;
  return !store.getState('dailyReports', []).some((x) => x.date === w.date);
}

function list() { return store.getState('dailyReports', []); }

module.exports = { generate, due, list, collect, render, settings };

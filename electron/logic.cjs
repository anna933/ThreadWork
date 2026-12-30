// Чистая логика без Electron и сети — покрыта тестами в test/logic.test.cjs.
// Правила статусов ревью совпадают со skill'ом code-review-board.

const KEY_RE = /\b([A-Z][A-Z0-9_]+-\d+)(?!\d)/g;

/** Все ключи Jira в строках (заголовок MR, ветка). Ветки бывают в нижнем регистре. */
function extractKeys(...texts) {
  const keys = new Set();
  for (const t of texts) {
    if (!t) continue;
    for (const m of String(t).toUpperCase().matchAll(KEY_RE)) keys.add(m[1]);
  }
  return [...keys];
}

/** key -> [mr] по заголовку и ветке MR. */
function mapMrsToIssues(mrs) {
  const map = {};
  for (const mr of mrs || []) {
    for (const key of extractKeys(mr.title, mr.source_branch)) {
      map[key] ||= [];
      if (!map[key].some((x) => x.id === mr.id)) map[key].push(mr);
    }
  }
  return map;
}

/** hq/hq!955 -> hq!955 ; hq/clients/encytropci.client!3 -> encytropci.client!3 */
function shortRef(mr) {
  const full = mr.references?.full || `${mr.project_id}!${mr.iid}`;
  const [proj, iid] = full.split('!');
  return `${proj.split('/').pop()}!${iid}`;
}
function projectPath(mr) {
  return (mr.references?.full || '').split('!')[0];
}

/**
 * Время GitLab → ISO в UTC. Коммиты приходят с поясом автора («13:42+04:00»), заметки и апрувы — в UTC («09:54Z»);
 * строками их сравнивать нельзя.
 */
const utc = (s) => {
  if (!s) return s || '';
  const t = Date.parse(s);
  return Number.isNaN(t) ? String(s) : new Date(t).toISOString();
};

const isSummaryNote = (body) => /^mr-review\s*(\[summary\]|summary)/i.test(String(body || '').trim());
/** Замечание команды /mr-review: «mr-review [major] …» */
const isMrReviewFinding = (body) => /^mr-review\s*\[(critical|major|minor|trivial)\]/i.test(String(body || '').trim());
const findingSeverity = (body) => (String(body || '').trim().match(/^mr-review\s*\[(\w+)\]/i) || [])[1]?.toLowerCase() || '';
const userNotes = (d) => (d.notes || []).filter((n) => !n.system);

/**
 * Замечания к МОЕМУ MR (я автор).
 * todo — нерешённые треды людей, где последнее слово не моё (надо ответить или исправить);
 * waiting — нерешённые, где мой ответ последний; general — общие заметки людей без моего ответа;
 * botOpen — открытые треды ботов (Duo).
 */
function authorThreads({ discussions, approvedBy = [], lastCommitAt, me, bots = [] }) {
  const human = [];
  const general = [];
  const botOpen = [];
  const selfFindings = []; // нерешённые замечания саморевью (/mr-review от моего имени), на которые ещё нет ответа
  const selfAnswered = []; // на них уже ответили (последнее слово моё), но тред не решён
  const summaries = []; // «mr-review Summary» от ревьюера-человека: ревью было, даже если замечаний нет
  for (const d of discussions || []) {
    const n = userNotes(d);
    if (!n.length) continue;
    const f = n[0];
    const l = n[n.length - 1];
    const who = f.author?.username;
    if (who === me) {
      // мои ответы и заметки — не замечания; но «mr-review [severity]» от моего имени — это находки саморевью.
      // Замечание и ответ на него пишутся от одного имени, поэтому «отвечено» = в треде есть ответ и последнее слово моё.
      if (isMrReviewFinding(f.body) && f.resolvable && !f.resolved) {
        const t = { ...threadInfo(d, f, l), severity: findingSeverity(f.body) };
        if (n.length > 1 && l.author?.username === me) selfAnswered.push(t);
        else selfFindings.push(t);
      }
      continue;
    }
    if (bots.includes(who)) {
      if (f.resolvable && !f.resolved && l.author?.username !== me) botOpen.push(threadInfo(d, f, l));
      continue;
    }
    if (isSummaryNote(f.body)) {
      summaries.push({ authorName: f.author?.name, at: utc(f.created_at) });
    } else if (f.resolvable) {
      human.push({ ...threadInfo(d, f, l), resolved: !!f.resolved, myReply: l.author?.username === me, at: utc(f.created_at), severity: findingSeverity(f.body) });
    } else {
      const answered = (discussions || []).some((d2) => userNotes(d2).some((x) => x.author?.username === me && utc(x.created_at) > utc(f.created_at)));
      if (!answered) general.push(threadInfo(d, f, l));
    }
  }
  const open = human.filter((h) => !h.resolved);
  const todo = open.filter((h) => !h.myReply);
  const waiting = open.filter((h) => h.myReply);
  const reviewers = [...new Set([...human, ...summaries].map((h) => h.authorName))];
  const lastReviewerNote = [...human, ...summaries].reduce((m, h) => (h.at > m ? h.at : m), '');
  const approved = approvedBy.filter((u) => u !== me);

  let state;
  if (todo.length || general.length) state = 'todo';
  else if (waiting.length) state = 'waiting';
  else if (human.length && approved.length) state = 'approved';
  else if (human.length) state = 'resolved';
  else if (approved.length) state = 'approved';
  else if (summaries.length) state = 'clean'; // ревьюер прогнал /mr-review, замечаний нет, апрува пока нет
  else state = 'not_reviewed';

  return {
    state, reviewers, approvedBy: approved, summaries,
    total: human.length, todo, waiting, general, botOpen, selfFindings, selfAnswered,
    commitAfterLastNote: human.length && lastCommitAt ? utc(lastCommitAt) > lastReviewerNote : null,
  };
}

/**
 * Моё ревью на чужом MR.
 * states (по приоритету действия): not_reviewed, author_replied, new_commits, resolved_not_approved, waiting_author, approved
 */
function myReview({ discussions, approvals = [], lastCommitAt, me }) {
  const mine = [];
  let myGeneral = 0;
  let myLast = '';
  for (const d of discussions || []) {
    const n = userNotes(d);
    if (!n.length) continue;
    for (const x of n) if (x.author?.username === me && utc(x.created_at) > myLast) myLast = utc(x.created_at);
    const f = n[0];
    const l = n[n.length - 1];
    if (f.author?.username !== me) continue;
    if (f.resolvable) mine.push({ ...threadInfo(d, f, l), resolved: !!f.resolved, authorReplied: l.author?.username !== me });
    else myGeneral++;
  }
  const appr = approvals.find((a) => a.username === me);
  if (appr?.approvedAt && utc(appr.approvedAt) > myLast) myLast = utc(appr.approvedAt);
  const open = mine.filter((t) => !t.resolved);
  const replied = open.filter((t) => t.authorReplied);
  const waiting = open.filter((t) => !t.authorReplied);
  const reviewed = !!appr || mine.length > 0 || myGeneral > 0;
  let newCommits = reviewed && lastCommitAt ? utc(lastCommitAt) > myLast : false;
  // мой апрув пережил push — GitLab не стал его сбрасывать (обычно это merge целевой ветки, а не новые изменения автора):
  // заново ревьюить не нужно, статус «мой апрув стоит», а про коммиты после апрува — только пометка
  const commitsAfterApproval = !!appr && newCommits;
  if (appr) newCommits = false;

  const states = [];
  if (!reviewed) states.push('not_reviewed');
  if (replied.length) states.push('author_replied');
  if (newCommits) states.push('new_commits');
  if (reviewed && !appr && !open.length && !newCommits) states.push('resolved_not_approved');
  if (waiting.length && !replied.length && !newCommits) states.push('waiting_author');
  if (appr && !open.length && !newCommits) states.push('approved');
  if (!states.length) states.push('waiting_author');

  return {
    state: states[0], states, approved: !!appr, commitsAfterApproval, myLast, replied, waiting,
    needsAction: ['not_reviewed', 'author_replied', 'new_commits', 'resolved_not_approved'].includes(states[0]),
  };
}

function threadInfo(d, f, l) {
  const pos = f.position || {};
  return {
    id: d.id,
    authorName: f.author?.name,
    authorUsername: f.author?.username,
    body: String(f.body || '').slice(0, 2000),
    lastBody: l && l !== f ? String(l.body || '').slice(0, 600) : '',
    lastAuthorName: l?.author?.name,
    file: pos.new_path || pos.old_path || '',
    line: pos.new_line || pos.old_line || null,
    createdAt: f.created_at,
  };
}

/**
 * Есть ли /mr-review на текущей ревизии MR: заметка «mr-review Summary» (от любого автора) новее последнего коммита.
 * То же условие проверяет merge-gate job mr-review-complete.
 */
function mrReviewStatus(discussions, lastCommitAt) {
  let last = '';
  for (const d of discussions || []) {
    for (const n of d.notes || []) {
      if (!n.system && /^mr-review\s+summary/i.test(String(n.body || '').trim()) && utc(n.created_at) > last) last = utc(n.created_at);
    }
  }
  return { lastSummaryAt: last || null, current: !!last && (!lastCommitAt || last > utc(lastCommitAt)) };
}

/** Что мешает мержу. Пустой массив — блокеров нет. */
function mergeBlockers(mr) {
  const out = [];
  const s = mr.detailed_merge_status;
  if (mr.has_conflicts || s === 'conflict') out.push({ code: 'conflict', text: `конфликт с ${mr.target_branch}` });
  else if (s === 'need_rebase') out.push({ code: 'need_rebase', text: `нужен rebase на ${mr.target_branch}` });
  if (mr.draft || s === 'draft_status') out.push({ code: 'draft', text: 'Draft' });
  if (s === 'requested_changes') out.push({ code: 'requested_changes', text: 'запрошены изменения' });
  if (s === 'blocked_status') out.push({ code: 'blocked', text: 'заблокирован другим MR' });
  if (mr.head_pipeline?.status === 'failed') out.push({ code: 'pipeline', text: 'пайплайн упал' });
  return out;
}

/** Уровень ревью по статусу задачи: 1, 2 или null. */
function reviewLevel(statusName) {
  const s = String(statusName || '').toLowerCase();
  if (/(code review|pending review) level 1/.test(s)) return 1;
  if (/(code review|pending review) level 2/.test(s)) return 2;
  return null;
}

/**
 * Искать ли MR задачи по ключу. Задачи «К выполнению» MR ещё не имеют — их не ищем (поиск GitLab ограничен по частоте).
 * Но у части статусов после разработки категория в Jira тоже «К выполнению»: «Ready for Testing Dev» у NHQ-7001
 * (21.12: MR hq!958 влит до спринта и без поиска пропал с карточки). Такие статусы ищем.
 */
function needsMrSearch(statusName, statusCategory) {
  if (statusCategory !== 'new') return true;
  return /ready|testing|released|review|deploy/i.test(String(statusName || ''));
}

/**
 * Подсказки о расхождении статуса в Jira и состояния MR.
 * issue: { status, statusCategory, assignedToMe }, mrs: [{ state, author, draft, blockers, approvedOk }]
 */
function statusHints({ status, statusCategory, assignedToMe }, mrs, me) {
  const hints = [];
  const open = mrs.filter((m) => m.state === 'opened');
  const mineOpen = open.filter((m) => m.authorUsername === me && !m.draft);
  const s = String(status || '').toLowerCase();
  const level = reviewLevel(status);
  const readyToMerge = /ready to merge/.test(s);

  if (assignedToMe && !level && !readyToMerge && statusCategory !== 'done' && !/testing|released|готово|закрыто/.test(s) && mineOpen.length) {
    hints.push({ code: 'needs_review_status', text: `MR уже на ревью, а статус «${status}»` });
  }
  if (readyToMerge && open.some((m) => m.blockers.some((b) => b.code === 'conflict' || b.code === 'need_rebase'))) {
    hints.push({ code: 'ready_but_conflict', text: 'Ready to merge, но мержить нельзя: конфликт' });
  } else if (readyToMerge && open.some((m) => !m.approvedOk)) {
    hints.push({ code: 'ready_not_approved', text: 'Ready to merge, но не все MR одобрены' });
  }
  if (level && !open.length && mrs.length === 0) {
    hints.push({ code: 'review_without_mr', text: 'В Code Review, но открытых MR нет' });
  }
  if (level && open.length && open.every((m) => m.approvedOk && !m.blockers.length)) {
    hints.push({ code: 'all_approved', text: 'Все MR одобрены — статус не сдвинут' });
  }
  return hints;
}

/** Время: секунды Jira → прогресс. */
function timeProgress(tt, claudeSeconds = 0) {
  const est = tt?.originalEstimateSeconds || 0;
  const spent = tt?.timeSpentSeconds || 0;
  if (!est && !spent) return { percent: 0, over: false, est, spent, label: 'нет оценки', claudeSeconds };
  const percent = est ? Math.round((spent / est) * 100) : 100;
  const over = est > 0 && spent > est;
  const label = `${fmtDuration(spent)} / ${est ? fmtDuration(est) : '?'}${over ? ` · +${fmtDuration(spent - est)}` : ''}`;
  return { percent: Math.min(100, percent), over, est, spent, label, claudeSeconds };
}

function fmtDuration(sec) {
  sec = Math.round(sec || 0);
  if (sec < 60) return sec ? `${sec}с` : '0ч';
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  if (!h) return `${m}м`;
  return m ? `${h}ч ${m}м` : `${h}ч`;
}

/** Строка «1h 30m», «2ч 15м», «45m», «1.5h» → секунды (для ворклога). */
function parseDuration(text) {
  const s = String(text || '').trim().toLowerCase().replace(',', '.');
  if (!s) return 0;
  let total = 0;
  let matched = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(w|н|d|д|h|ч|m|м)/g)) {
    matched = true;
    const v = parseFloat(m[1]);
    const unit = { w: 5 * 8 * 3600, н: 5 * 8 * 3600, d: 8 * 3600, д: 8 * 3600, h: 3600, ч: 3600, m: 60, м: 60 }[m[2]];
    total += v * unit;
  }
  if (!matched && /^\d+(\.\d+)?$/.test(s)) total = parseFloat(s) * 3600; // голое число = часы
  return Math.round(total);
}

/**
 * Служебные уведомления MCP-серверов, которые модель иногда переносит в ответ дословно
 * (например, «Your Atlassian connection is using a deprecated V1 endpoint…»). Это не часть отчёта.
 */
const SERVICE_NOTICE_RES = [
  /\bconnection is using a deprecated V\d+ endpoint\b/i,
  /mcp\.atlassian\.com\/v\d+\/mcp/i,
];

/** Текст без абзацев со служебными уведомлениями MCP-серверов. */
function stripServiceNotices(text) {
  const t = String(text || '');
  if (!SERVICE_NOTICE_RES.some((re) => re.test(t))) return t;
  return t.split(/\n{2,}/)
    .map((p) => p.split('\n').filter((l) => !SERVICE_NOTICE_RES.some((re) => re.test(l))).join('\n'))
    .filter((p) => p.trim())
    .join('\n\n')
    .trim();
}

/**
 * Список инструментов для --allowedTools: через запятую или пробел, но внутри скобок правила
 * («Bash(glab mr view:*)», «Bash(git -c protocol.file.allow=always submodule:*)») не резать. Без повторов.
 */
function splitToolList(text) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (const ch of String(text || '')) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (!depth && /[\s,]/.test(ch)) { if (cur) out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) out.push(cur);
  return [...new Set(out)];
}

/**
 * Заголовок SKILL.md / команды: «---\nname: x\ndescription: …\n---». Значения в одну строку, в кавычках или блоком «>» / «|».
 */
function frontmatter(text) {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ''));
  if (!m) return {};
  const out = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^[>|][+-]?$/.test(v)) {
      const block = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      v = block.filter(Boolean).join(' ');
    } else if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    out[kv[1]] = v;
  }
  return out;
}

/** Разбор строки вывода `claude -p --output-format stream-json`. */
function parseStreamLine(line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return line.trim() ? [{ kind: 'raw', text: line }] : []; }
  const out = [];
  if (ev.type === 'system' && ev.subtype === 'init') {
    out.push({ kind: 'init', sessionId: ev.session_id, text: `Сессия ${ev.session_id}, модель ${ev.model || '?'}` });
  } else if (ev.type === 'system' && ev.subtype === 'compact_boundary') {
    out.push({ kind: 'compact', text: 'Контекст сжат' });
  } else if (ev.type === 'assistant') {
    const parent = ev.parent_tool_use_id || undefined;
    for (const c of ev.message?.content || []) {
      // текст субагента — не ответ в чат, он виден в итоге агента
      if (c.type === 'text' && c.text?.trim() && !parent) {
        const text = stripServiceNotices(c.text);
        if (text.trim()) out.push({ kind: 'text', text });
      }
      else if (c.type === 'tool_use') out.push(toolEntry(c, parent));
    }
  } else if (ev.type === 'user') {
    for (const c of ev.message?.content || []) {
      if (c.type === 'tool_result') out.push(toolResultEntry(c, ev.parent_tool_use_id || undefined));
    }
  } else if (ev.type === 'result') {
    out.push({
      kind: 'result', text: stripServiceNotices(ev.result || ''), isError: !!ev.is_error || ev.subtype !== 'success',
      costUsd: ev.total_cost_usd, turns: ev.num_turns, sessionId: ev.session_id, durationMs: ev.duration_ms,
    });
  }
  return out;
}

/**
 * Заполнение контекста сессии Claude по событиям stream-json.
 * usage последнего ответа основного агента (не субагентов): input + cache read + cache creation + output.
 * Окно модели — из result.modelUsage[].contextWindow, иначе 1M для моделей с «[1m]», иначе 200k.
 * compactWindow — autoCompactWindow из ~/.claude/settings.json: Claude Code сжимает историю уже на этом пороге,
 * поэтому проценты считаются от меньшего из двух (window), а окно модели остаётся в modelWindow.
 */
function updateContext(prev, ev, compactWindow = 0) {
  const c = { ...(prev || {}) };
  c.window = c.modelWindow || c.window;
  if (ev && typeof ev === 'object') {
    // усилие (effort) — если Claude Code сообщает его в событии (в файле сессии оно у каждого ответа)
    if (typeof ev.effort === 'string' && ev.effort && !ev.isSidechain && !ev.parent_tool_use_id) c.effort = ev.effort;
    if (ev.type === 'system' && ev.subtype === 'init' && ev.model) {
      c.model = ev.model;
      if (!c.window) c.window = /\[1m\]/i.test(ev.model) ? 1000000 : 200000;
    } else if (ev.type === 'assistant' && !ev.parent_tool_use_id && !ev.isSidechain && ev.message?.usage) {
      const u = ev.message.usage;
      if (!c.model && ev.message.model) c.model = ev.message.model;
      const t = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
      if (t > 0) c.tokens = t;
    } else if (ev.type === 'result' && ev.modelUsage && typeof ev.modelUsage === 'object') {
      const w = Math.max(0, ...Object.values(ev.modelUsage).map((m) => m?.contextWindow || 0));
      if (w > 0) c.window = w;
    }
  }
  if (!c.window) c.window = 200000;
  // окно не сообщили, а контекст больше 200k — значит, модель с окном 1M
  if (c.tokens > c.window) c.window = 1000000;
  c.modelWindow = c.window;
  const limit = Number(compactWindow) || 0;
  if (limit > 0 && limit < c.window) { c.window = limit; c.compactWindow = limit; } else delete c.compactWindow;
  c.pct = c.tokens ? Math.min(100, Math.round((c.tokens / c.window) * 100)) : 0;
  return c;
}

/**
 * Время нескольких параллельных процессов Claude одного запуска (параллельное ревью MR одной задачи):
 * в Tempo идёт время по часам — объединение интервалов, а не сумма процессов. Разбивка по видам работы
 * сохраняет пропорции. parts: [{ acc: { вид: мс }, start, end }] → { acc, wallMs }
 */
function wallClockTime(parts) {
  const list = (parts || []).filter((p) => p && p.end > p.start);
  const iv = list.map((p) => [p.start, p.end]).sort((a, b) => a[0] - b[0]);
  let wall = 0; let cs = null; let ce = null;
  for (const [s, e] of iv) {
    if (cs === null || s > ce) { if (cs !== null) wall += ce - cs; cs = s; ce = e; } else ce = Math.max(ce, e);
  }
  if (cs !== null) wall += ce - cs;
  const sum = {};
  let total = 0;
  for (const p of list) for (const [k, ms] of Object.entries(p.acc || {})) { sum[k] = (sum[k] || 0) + ms; total += ms; }
  const f = total > wall && total > 0 ? wall / total : 1;
  const acc = {};
  for (const [k, ms] of Object.entries(sum)) { const v = Math.round(ms * f); if (v > 0) acc[k] = v; }
  return { acc, wallMs: wall };
}

const AGENT_TOOLS = new Set(['Agent', 'Task']);
const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('\n') : '');

/**
 * Агенты (субагенты) сессии по событиям stream-json, как в Claude Code:
 * старт — tool_use Agent/Task основного агента; обычный заканчивается своим tool_result,
 * фоновый («Async agent launched») — уведомлением <task-notification> с его <tool-use-id>.
 * → { running: { [toolUseId]: { desc, type, bg, startedAt, last } }, finished }
 */
function updateAgents(prev, ev, now = Date.now()) {
  const st = { running: { ...(prev?.running || {}) }, finished: prev?.finished || 0 };
  if (!ev || typeof ev !== 'object') return st;
  const content = ev.message?.content;
  if (ev.type === 'assistant' && Array.isArray(content)) {
    for (const c of content) {
      if (c.type !== 'tool_use') continue;
      if (!ev.parent_tool_use_id && AGENT_TOOLS.has(c.name)) {
        st.running[c.id] = { desc: String(c.input?.description || c.input?.subagent_type || 'агент').slice(0, 120), type: c.input?.subagent_type || '', bg: false, startedAt: now, last: '' };
      } else if (ev.parent_tool_use_id && st.running[ev.parent_tool_use_id]) {
        // действие внутри агента — последнее показываем рядом с ним
        st.running[ev.parent_tool_use_id] = { ...st.running[ev.parent_tool_use_id], last: describeTool(c.name, c.input).slice(0, 140) };
      }
    }
  } else if (ev.type === 'user') {
    const parts = Array.isArray(content) ? content : [{ type: 'text', text: content }];
    for (const c of parts) {
      if (c?.type === 'tool_result' && st.running[c.tool_use_id]) {
        if (/Async agent launched/i.test(textOf(c.content))) st.running[c.tool_use_id] = { ...st.running[c.tool_use_id], bg: true };
        else { delete st.running[c.tool_use_id]; st.finished++; }
      }
      const t = c?.type === 'text' ? String(c.text || '') : '';
      if (t.includes('<task-notification>')) {
        const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(t)?.[1]?.trim();
        const status = /<status>([^<]+)<\/status>/.exec(t)?.[1]?.trim() || '';
        if (id && st.running[id] && !/running/i.test(status)) { delete st.running[id]; st.finished++; }
      }
    }
  }
  return st;
}

/**
 * Claude уже дал итог хода (result), но процесс `claude -p` ещё жив: он не выходит, пока идёт фоновая команда.
 * → время итога, или null — ход продолжается (новое действие Claude) либо ещё работают субагенты: их обрывать нельзя.
 */
function replyDoneAt(prev, ev, agents, now = Date.now()) {
  if (ev?.type === 'result') return Object.keys(agents?.running || {}).length ? null : now;
  if (ev?.type === 'assistant' || ev?.type === 'user') return null;
  return prev || null;
}

/**
 * Сведения о сессии Claude Code из её файла: заполнение контекста (по последнему ответу основного агента),
 * стоимость и время работы (последняя запись cost-state).
 */
/**
 * Усилие (effort), с которым Claude Code запустит модель, если оно не передано флагом --effort:
 * переменная CLAUDE_CODE_EFFORT_LEVEL → modelSettings[модель].effortLevel → effortLevel из ~/.claude/settings.json.
 */
function effortFor(ccSettings, model, env = {}) {
  if (env.CLAUDE_CODE_EFFORT_LEVEL) return String(env.CLAUDE_CODE_EFFORT_LEVEL);
  const base = String(model || '').replace(/\[[^\]]*\]$/, '');
  return ccSettings?.modelSettings?.[base]?.effortLevel || ccSettings?.effortLevel || '';
}

/** Последнее усилие (effort) основной сессии в тексте файла сессии Claude Code. */
function lastEffort(text) {
  let effort = '';
  for (const line of String(text || '').split('\n')) {
    if (!line.includes('"effort":"') || line.includes('"isSidechain":true')) continue;
    const m = line.match(/"effort":"([a-z]+)"/);
    if (m) effort = m[1];
  }
  return effort;
}

const MODEL_FAMILIES = ['opus', 'fable', 'sonnet', 'haiku'];

/**
 * Список моделей как в меню Claude: из кэша Claude Code (~/.claude.json: additionalModelCostsCache — модели,
 * доступные аккаунту; additionalModelOptionsCache — дополнительные) и modelSettings из ~/.claude/settings.json.
 * main — новейшая модель каждого семейства (Opus, Fable, Sonnet, Haiku), other — остальные, новые сверху.
 */
function modelCatalog(claudeJson, ccSettings) {
  const ids = new Set([
    ...Object.keys(claudeJson?.additionalModelCostsCache || {}),
    ...(claudeJson?.additionalModelOptionsCache || []).filter((o) => o && !o.disabled).map((o) => String(o.value || '').replace(/\[[^\]]*\]$/, '')),
    ...Object.keys(ccSettings?.modelSettings || {}),
  ]);
  const models = [];
  for (const id of ids) {
    const m = String(id).match(/^claude-(opus|fable|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
    if (!m) continue;
    const ver = Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0);
    const label = `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
    if (models.some((x) => x.label === label)) continue;
    models.push({ id, family: m[1], ver, label });
  }
  models.sort((a, b) => b.ver - a.ver || MODEL_FAMILIES.indexOf(a.family) - MODEL_FAMILIES.indexOf(b.family));
  const main = MODEL_FAMILIES.map((f) => models.find((x) => x.family === f)).filter(Boolean);
  const other = models.filter((x) => !main.includes(x));
  return { main, other, defaultModel: ccSettings?.model || '', defaultEffort: ccSettings?.effortLevel || '' };
}

function sessionStats(text, compactWindow = 0) {
  let context = null;
  let costUsd = 0;
  let agentMs = 0;
  for (const line of String(text || '').split('\n')) {
    if (line.includes('"type":"cost-state"')) {
      try {
        const ev = JSON.parse(line);
        costUsd = ev.totalCostUSD || costUsd;
        agentMs = (ev.totalAPIDuration || 0) + (ev.totalToolDuration || 0) || agentMs;
      } catch { /* ignore */ }
    } else if (line.includes('"type":"assistant"') && line.includes('"usage"')) {
      try { context = updateContext(context, JSON.parse(line), compactWindow); } catch { /* ignore */ }
    }
  }
  const effort = lastEffort(text);
  if (context && effort) context.effort = effort;
  return { context: context?.tokens ? context : null, costUsd, agentMs };
}

/** Текст сообщения Claude Code без служебных вставок (<system-reminder>, команды, вывод команд). */
function cleanPromptText(content) {
  const raw = typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter((c) => c?.type === 'text').map((c) => c.text || '').join('\n') : '';
  return raw.replace(/<(system-reminder|command-[a-z-]+|local-command-[a-z-]+|ide_[a-z_]+|desktop-app-activity)[^>]*>[\s\S]*?<\/\1>/g, '').trim();
}

/**
 * Сводка файла сессии Claude Code (~/.claude/projects/<папка>/<id>.jsonl) по его тексту:
 * id, папка, ветка, название (custom-title / ai-title / summary), первое сообщение человека.
 */
function sessionMeta(text) {
  const m = { sessionId: '', cwd: '', gitBranch: '', title: '', firstPrompt: '', userTurns: 0 };
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    if (!line || line.length > 200000) continue;
    if (line.includes('"custom-title"') || line.includes('"ai-title"') || line.includes('"type":"summary"')) {
      try {
        const ev = JSON.parse(line);
        const t = ev.customTitle || ev.aiTitle || ev.title || (ev.type === 'summary' ? ev.summary : '');
        // своё название (custom-title) важнее автоматического
        if (t && (ev.type === 'custom-title' || !m.customTitle)) { m.title = String(t); if (ev.type === 'custom-title') m.customTitle = true; }
      } catch { /* ignore */ }
      continue;
    }
    if (!line.includes('"type":"user"')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type !== 'user' || ev.isSidechain) continue;
    if (!m.sessionId && ev.sessionId) m.sessionId = ev.sessionId;
    if (!m.cwd && ev.cwd) m.cwd = ev.cwd;
    if (ev.gitBranch) m.gitBranch = ev.gitBranch;
    const t = cleanPromptText(ev.message?.content);
    if (t) { m.userTurns++; if (!m.firstPrompt) m.firstPrompt = t.slice(0, 300); }
  }
  delete m.customTitle;
  return m;
}

/** Ключ задачи Jira (проекты из настроек) в названии, ветке, папке или первом сообщении сессии. */
function sessionIssueKey(meta, jiraProjects) {
  const keys = (jiraProjects || []).filter(Boolean).map((k) => k.replace(/[^A-Za-z0-9]/g, ''));
  if (!keys.length) return '';
  const re = new RegExp(`\\b(${keys.join('|')})-(\\d+)\\b`, 'i');
  for (const s of [meta.title, meta.gitBranch, meta.cwd, meta.firstPrompt]) {
    const x = re.exec(String(s || ''));
    if (x) return `${x[1].toUpperCase()}-${x[2]}`;
  }
  return '';
}

/** Путь внутри одной из папок (без учёта регистра на Windows). */
function isUnder(p, roots) {
  const norm = (s) => String(s || '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
  const x = norm(p);
  return x !== '' && (roots || []).some((r) => { const n = norm(r); return n && (x === n || x.startsWith(n + '/')); });
}

/**
 * Путь worktree репозитория для разработки задачи. inClone — внутри клона (.claude/worktrees/<KEY>-<линия>),
 * иначе подпапка папки задачи (root/<репозиторий>), как раньше.
 */
// Папка задач по умолчанию: на диске D, если он есть и домашняя папка на C (C обычно маленький), иначе в домашней папке.
function defaultWorktreesDir({ home, hasD }) {
  const h = String(home || '');
  if (hasD && /^c:/i.test(h)) return 'D:\\threadwork-worktrees';
  return `${h.replace(/[\\/]+$/, '')}${h.includes('/') && !h.includes('\\') ? '/' : '\\'}threadwork-worktrees`;
}

const joinPath = (base, name) => {
  const b = String(base).replace(/[\\/]+$/, '');
  return `${b}${b.includes('\\') || !b.includes('/') ? '\\' : '/'}${name}`;
};

/**
 * Папка hq-llm-wiki для агентов: указанная в настройках (если в ней есть WIKI.md),
 * иначе <папка с проектами>\hq-llm-wiki, если она там есть. Нет вики — ''.
 */
/**
 * Claude Code не может работать без нового входа: истёк или отозван токен claude.ai, нет входа, неверный ключ.
 * Такой текст приходит в результате запуска или в stderr; лечится только командой `claude auth login`.
 */
function isAuthError(text) {
  return /OAuth (access )?token (has )?(expired|been revoked)|Failed to authenticate|Re-?authenticate to continue|Not logged in|Please run \/login|Invalid API key|API Error: 401\b/i.test(String(text || ''));
}

const TOOL_INSTALL = {
  glab: 'winget install glab.glab',
  git: 'winget install Git.Git',
};
/**
 * Понятный текст вместо «spawn glab ENOENT»: программы нет в PATH приложения.
 * null — ошибка другая. PATH читается при старте, поэтому после установки нужен перезапуск.
 */
function missingToolMessage(cmd, err) {
  if (!err || err.code !== 'ENOENT') return null;
  const install = TOOL_INSTALL[cmd];
  return `${cmd} не найден: не установлен или его нет в PATH.`
    + (install ? ` Установите: ${install}.` : '')
    + ' После установки полностью перезапустите ThreadWork.';
}

/** Значение из вывода `reg query <ключ> /v Path` (REG_SZ или REG_EXPAND_SZ); '' — значения нет. */
function parseRegValue(stdout) {
  const m = String(stdout || '').match(/^\s*\S+\s+REG_(?:EXPAND_)?SZ\s+(.*)$/m);
  return m ? m[1].trim() : '';
}

/**
 * PATH процесса + папки из сохранённых PATH системы и пользователя, которых в нём нет.
 * Процесс получает PATH при старте от того, кто его запустил (терминал, установщик),
 * поэтому программа, установленная позже, без этого не находится до перезагрузки Windows.
 * Порядок текущего PATH сохраняется, %VAR% раскрываются из env.
 */
function mergePath(current, saved, env = {}) {
  const expand = (s) => s.replace(/%([^%]+)%/g, (all, name) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? env[key] : all;
  });
  const norm = (s) => s.toLowerCase().replace(/[\\/]+$/, '');
  const parts = String(current || '').split(';').filter(Boolean);
  const seen = new Set(parts.map(norm));
  for (const list of saved) {
    for (const raw of String(list || '').split(';')) {
      const dir = expand(raw.trim());
      if (dir && !seen.has(norm(dir))) { seen.add(norm(dir)); parts.push(dir); }
    }
  }
  return parts.join(';');
}

/** MR, над которыми работает задание запуска (ревью, замечания, конфликт): [{ ref, url }] без повторов, к уже известным. */
/** GitLab ответил glab кодом 401. */
function isGitlab401(msg) { return /\b401\b|unauthori[sz]ed/i.test(String(msg || '')); }

/** GitLab ответил 401, но вход в glab рабочий: дело в самом действии, а не во входе. */
function gitlabDeniedText(msg) {
  return `GitLab отклонил действие (401), хотя вход в glab рабочий: нет прав или действие уже выполнено. Ответ: ${String(msg || '').replace(/\s+/g, ' ').trim().slice(0, 200)}`;
}

/**
 * Один MR бывает у нескольких задач — ревью ему нужно одно. Делит MR нового ревью на todo (запускать) и shared
 * ([{ ref, id, key, why }]): 'running' — ревью уже идёт или стоит в очереди в другом чате; 'asked' — ревью этого же
 * коммита (sha) закончено и ждёт решения человека. Новые коммиты после того ревью или sha неизвестен — ревью нужно.
 * runs — запуски (reviewUrls — MR текущего задания ревью), id — чат, из которого запускают.
 */
function splitSharedReviews(mrs, runs, id) {
  const todo = [];
  const shared = [];
  const others = (runs || []).filter((r) => r.id !== id);
  const runningIn = (r, url) => (['queued', 'preparing', 'running'].includes(r.status) && (r.reviewUrls || []).includes(url))
    || (r.queue || []).some((q) => q.job?.kind === 'review' && (q.job.mrs || []).some((m) => m.url === url));
  const askedIn = (r, m) => !!m.sha && [...(r.approvalAsks || []), ...(r.findingAsks || [])]
    .some((a) => a.state === 'ask' && a.url === m.url && a.sha === m.sha);
  for (const m of mrs || []) {
    const running = m.url && others.find((r) => runningIn(r, m.url));
    const hit = running || (m.url && others.find((r) => askedIn(r, m)));
    if (hit) shared.push({ ref: m.ref, id: hit.id, key: hit.key, why: running ? 'running' : 'asked' });
    else todo.push(m);
  }
  return { todo, shared };
}

function mrLinksOf(job, known = []) {
  const out = [...(known || [])];
  const mrs = [...(job?.mrs || []), job?.mr, ...(job?.items || []).map((x) => x?.mr)];
  for (const m of mrs) if (m?.url && !out.some((x) => x.url === m.url)) out.push({ ref: m.ref || m.url, url: m.url });
  return out;
}

function resolveWikiDir({ configured, reposDir, exists }) {
  const own = String(configured || '').trim().replace(/[\\/]+$/, '');
  if (own) return exists(joinPath(own, 'WIKI.md')) ? own : '';
  if (!String(reposDir || '').trim()) return '';
  const guess = joinPath(reposDir, 'hq-llm-wiki');
  return exists(joinPath(guess, 'WIKI.md')) ? guess : '';
}

function devWorktreePath({ inClone, root, repoPath, repoName, key, line }) {
  const norm = (s) => String(s || '').replace(/[\\/]+/g, '/').replace(/\/$/, '');
  if (inClone && repoPath) return `${norm(repoPath)}/.claude/worktrees/${String(`${key}-${line}`).replace(/[^\w.-]+/g, '_')}`;
  return `${norm(root)}/${repoName}`;
}

/**
 * Путь worktree ревью MR в папке из настроек (review.worktreesDir); '' — папки нет, worktree там, где велит /mr-review
 * (.claude/worktrees/mr-review-<iid> в клоне). Имя включает проект: у MR разных репозиториев iid совпадают.
 */
function reviewWorktreePath(baseDir, mr) {
  const base = String(baseDir || '').trim().replace(/[\\/]+/g, '/').replace(/\/$/, '');
  if (!base || !mr?.iid) return '';
  const proj = String(mr.projectPath || '').replace(/[^\w.-]+/g, '_') || 'mr';
  return `${base}/mr-review-${proj}-${mr.iid}`;
}

/** История сессии Claude Code → записи лога ThreadWork (мои сообщения, ответы и действия Claude), последние max. */
function sessionToLog(text, max = 400) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line || !(line.includes('"type":"user"') || line.includes('"type":"assistant"'))) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.isSidechain) continue;
    const t = Date.parse(ev.timestamp) || 0;
    if (ev.type === 'user') {
      const results = Array.isArray(ev.message?.content) ? ev.message.content.filter((c) => c?.type === 'tool_result') : [];
      for (const c of results) out.push({ t, ...toolResultEntry(c) });
      const s = results.length ? '' : cleanPromptText(ev.message?.content);
      if (s) out.push({ t, kind: 'user', text: s });
    } else if (ev.type === 'assistant') {
      for (const c of ev.message?.content || []) {
        if (c.type === 'text' && c.text?.trim()) {
          const text = stripServiceNotices(c.text);
          if (text.trim()) out.push({ t, kind: 'text', text });
        }
        else if (c.type === 'tool_use') out.push({ t, ...toolEntry(c) });
      }
    }
  }
  return out.slice(-max);
}

function describeTool(name, input = {}) {
  switch (name) {
    case 'Bash': return `$ ${input.command}`;
    case 'Read': return `Читает ${input.file_path}`;
    case 'Edit': case 'MultiEdit': return `Правит ${input.file_path}`;
    case 'Write': return `Создаёт ${input.file_path}`;
    case 'Grep': return `Ищет «${input.pattern}»`;
    case 'Glob': return `Файлы ${input.pattern}`;
    case 'TodoWrite': return `План: ${(input.todos || []).map((t) => (t.status === 'completed' ? '✓ ' : '• ') + t.content).join('; ')}`;
    default: return `${name} ${JSON.stringify(input).slice(0, 200)}`;
  }
}

const base = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
const clip = (v, n) => { const t = String(v ?? ''); return t.length > n ? t.slice(0, n) + '…' : t; };
const firstLine = (v) => String(v || '').split('\n')[0];
/** getJiraIssue / get_jira_issue → «Get jira issue» */
function humanize(id) {
  const w = String(id || '').replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim().toLowerCase();
  return w.charAt(0).toUpperCase() + w.slice(1);
}
/** mcp__atlassian__getJiraIssue → { server: 'atlassian', tool: 'getJiraIssue' }; у серверов-коннекторов имя — UUID, его не показываем */
function mcpName(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(name || ''));
  if (!m) return null;
  const server = /^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(m[1]) ? 'MCP' : m[1].replace(/^claude[_-]ai[_-]/i, '').replace(/[_-]+/g, ' ');
  return { server, tool: m[2] };
}
/** Правка как маленький diff (−старое / +новое) для карточки в чате. */
function editDiff(name, input = {}) {
  const lines = (pre, txt) => String(txt ?? '').split('\n').map((l) => pre + l);
  let out = [];
  if (name === 'Edit') out = [...lines('-', input.old_string), ...lines('+', input.new_string)];
  else if (name === 'MultiEdit') for (const e of input.edits || []) out.push(...lines('-', e.old_string), ...lines('+', e.new_string), '');
  else if (name === 'Write') out = lines('+', input.content);
  else return undefined;
  return clip(out.slice(0, 60).join('\n'), 2500);
}

/**
 * Вызов инструмента → запись лога для чата в виде Claude: id (для связи с результатом), имя,
 * подпись (label: описание команды, файл, запрос), деталь (команда, путь), diff правки, план (TodoWrite),
 * parent — вызов внутри субагента. text — прежняя строка (поиск, старые версии).
 */
function toolEntry(c, parent) {
  const name = c.name || '';
  const input = c.input || {};
  const e = { kind: 'tool', id: c.id, name, text: clip(describeTool(name, input), 600) };
  if (parent) e.parent = parent;
  const mcp = mcpName(name);
  let label = ''; let detail = '';
  switch (name) {
    case 'Bash': label = input.description || firstLine(input.command); detail = input.command; break;
    case 'PowerShell': label = input.description || firstLine(input.command); detail = input.command; break;
    case 'Read': label = `Прочитал ${base(input.file_path)}`; detail = input.file_path; break;
    case 'Edit': case 'MultiEdit': label = `Изменил ${base(input.file_path)}`; detail = input.file_path; break;
    case 'Write': label = `Создал ${base(input.file_path)}`; detail = input.file_path; break;
    case 'NotebookEdit': label = `Изменил ${base(input.notebook_path)}`; detail = input.notebook_path; break;
    case 'Grep': label = `Поиск «${input.pattern}»`; detail = input.path || input.glob || ''; break;
    case 'Glob': label = `Файлы ${input.pattern}`; detail = input.path || ''; break;
    case 'WebFetch': label = 'Открыл страницу'; detail = input.url; break;
    case 'WebSearch': label = `Поиск в интернете «${input.query}»`; break;
    case 'Agent': case 'Task': label = input.description || 'Агент'; detail = input.subagent_type || ''; break;
    case 'TodoWrite': label = 'План обновлён'; e.todos = (input.todos || []).map((t) => ({ content: t.content, status: t.status, active: t.activeForm })); break;
    case 'Skill': label = `Навык ${input.skill || ''}`.trim(); detail = input.args || ''; break;
    case 'ToolSearch': label = 'Загрузка инструментов'; detail = input.query || ''; break;
    default:
      if (mcp) { label = humanize(mcp.tool); e.server = mcp.server; detail = clip(JSON.stringify(input), 300); }
      else { label = humanize(name); detail = clip(JSON.stringify(input), 300); }
  }
  e.label = clip(label, 200);
  if (detail) e.detail = clip(detail, 1500);
  const diff = editDiff(name, input);
  if (diff) e.diff = diff;
  return e;
}

/** Результат инструмента → запись лога: ошибки — kind 'error' (как раньше), остальное — 'toolres'; текст обрезан. */
function toolResultEntry(c, parent) {
  const t = typeof c.content === 'string' ? c.content
    : (c.content || []).map((x) => (x.type === 'text' ? x.text || '' : x.type === 'image' ? '[картинка]' : '')).join('\n');
  const e = { kind: c.is_error ? 'error' : 'toolres', id: c.tool_use_id, text: clip(String(t).trim(), c.is_error ? 1500 : 2000) };
  if (parent) e.parent = parent;
  return e;
}

/** Имя ветки по шаблону: {key}-{line} → NHQ-6774-hq */
function branchName(template, key, line) {
  return String(template || '{key}-{line}').replace('{key}', key).replace('{line}', line).replace(/-+$/, '');
}

function projectForIssue(projects, issueKey) {
  const p = String(issueKey).split('-')[0].toUpperCase();
  return (projects || []).find((x) => String(x.jiraProject).trim().toUpperCase() === p) || null;
}

/**
 * Линия (hq/dev), от которой строить план задачи, — подсказка по тексту задачи; человек может выбрать другую.
 * 1) метка, версия или компонент с именем линии; 2) явные упоминания ветки в заголовке, описании и комментариях
 * (origin/dev, «ветка dev», into dev, `dev`, NHQ-1-dev) — свежие комментарии весят больше; иначе — первая линия проекта.
 * «HQ» как название продукта ветку не означает, поэтому голое слово не считается. → { line, reason }
 */
function suggestPlanLine(issue, lines = ['hq', 'dev']) {
  const f = issue?.fields || {};
  const ls = (lines?.length ? lines : ['hq']).map((l) => String(l).toLowerCase());
  const tags = [...(f.labels || []), ...(f.fixVersions || []).map((v) => v?.name), ...(f.components || []).map((c) => c?.name)]
    .map((x) => String(x || '').toLowerCase().trim());
  const tag = ls.find((l) => tags.includes(l));
  if (tag) return { line: tag, reason: `метка или версия задачи «${tag}»` };
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
  const comments = (f.comment?.comments || []).slice(-8).map((c) => String(c.body || ''));
  const texts = [f.summary, f.description, ...comments].map((t) => String(t || ''));
  const score = Object.fromEntries(ls.map((l) => [l, 0]));
  texts.forEach((t, idx) => {
    const w = idx < 2 ? 1 : 1 + (idx - 1) / comments.length; // последние комментарии весомее
    for (const l of ls) {
      const L = esc(l);
      // границы слова через \p{L}: \b в JS не видит кириллицу
      const B = '(?<![\\p{L}\\d_])', E = '(?![\\p{L}\\d_])', Q = '[`\'"«»]';
      const re = new RegExp([
        `origin/${L}${E}`,
        `${B}(?:branch|into|target(?:\\s+branch)?|base|ветк\\p{L}*|линия|линию|база|базу)[\\s:]+${Q}?${L}${E}`,
        `${B}${Q}?${L}${Q}?\\s+(?:branch|ветк\\p{L}*)${E}`,
        `\`${L}\``,
        `${B}[a-z][a-z0-9]+-\\d+-${L}${E}`,
      ].join('|'), 'giu');
      score[l] += (t.match(re) || []).length * w;
    }
  });
  const best = ls.slice().sort((a, b) => score[b] - score[a])[0];
  if (score[best] > 0 && ls.every((l) => l === best || score[l] < score[best])) {
    return { line: best, reason: `в задаче упомянута ветка ${best}` };
  }
  return { line: ls[0], reason: 'по умолчанию — в задаче ветка не указана' };
}

/** Все комментарии задачи целиком, от старых к новым: «- Имя (дата): текст». Не обрезать — в них причина переоткрытия и уточнения. */
function commentLines(issue) {
  return (issue?.fields?.comment?.comments || [])
    .map((c) => `- ${c.author?.displayName || '?'}${c.created ? ` (${String(c.created).slice(0, 16).replace('T', ' ')})` : ''}: ${String(c.body || '').trim()}`);
}

/**
 * Последнее переоткрытие задачи: кто, когда и комментарии с причиной. histories — история Jira (changelog).
 * Причина — комментарии того, кто переоткрыл (тестировщик), за сутки вокруг перехода; их нет — первый комментарий человека
 * после перехода, иначе последний до него. → { at, by, comments: [{ author, at, text }] } или null.
 */
function reopenInfo(issue, histories) {
  const moves = (histories || [])
    .filter((h) => (h.items || []).some((x) => x.field === 'status' && /reopen|re-open|повторно|переоткр/i.test(x.toString || '')))
    .map((h) => ({ at: Date.parse(h.created) || 0, by: h.author?.displayName || '', id: h.author?.accountId || '' }))
    .sort((a, b) => a.at - b.at);
  const last = moves.pop();
  if (!last) return null;
  const people = (issue?.fields?.comment?.comments || [])
    .map((c) => ({ author: c.author?.displayName || '', id: c.author?.accountId || '', at: Date.parse(c.created) || 0, text: String(c.body || '').trim() }))
    .filter((c) => c.text && !/^gitlab$/i.test(c.author) && !c.text.includes(TASK_PLAN_SIGNATURE));
  let picked = people.filter((c) => (last.id ? c.id === last.id : c.author === last.by) && Math.abs(c.at - last.at) <= 864e5);
  if (!picked.length) picked = [people.find((c) => c.at >= last.at) || people[people.length - 1]].filter(Boolean);
  return { at: last.at, by: last.by, comments: picked.map(({ author, at, text }) => ({ author, at, text })) };
}

/**
 * Линия (hq/dev), от которой вести разработку, — предложение, человек может выбрать другую.
 * 1) линия плана (его фазы и строки кода — от неё), если план не старше merge; 2) куда смержен последний MR задачи;
 * 3) текст задачи (suggestPlanLine). rounds — { [линия]: [{ ref, mergedAt }] } смерженные MR. → { line, reason }
 */
function suggestDevLine({ issue, lines, rounds = {}, plan = null }) {
  const merged = lines.flatMap((line) => (rounds[line] || []).map((m) => ({ ...m, line, at: Date.parse(m.mergedAt) || 0 }))).sort((a, b) => b.at - a.at)[0];
  if (plan?.line && lines.includes(plan.line) && !(merged && plan.at < merged.at)) return { line: plan.line, reason: `план задачи составлен по коду ${plan.line}` };
  if (merged) return { line: merged.line, reason: `прошлый MR задачи (${merged.ref}) смержен по линии ${merged.line}` };
  return suggestPlanLine(issue, lines);
}

/** Линия (hq/dev) по целевой ветке MR в настройках репозитория. */
function lineForTarget(repoCfg, targetBranch) {
  const bases = repoCfg?.bases || {};
  return Object.keys(bases).find((line) => bases[line] === targetBranch) || targetBranch;
}

/** git@host:hq/hq.git, https://host/hq/hq.git, ssh://git@host:22/hq/hq → hq/hq */
function normalizeRepoUrl(url) {
  let s = String(url || '').trim().toLowerCase();
  const hadProto = /^[a-z+]+:\/\//.test(s);
  s = s.replace(/^[a-z+]+:\/\//, '');        // протокол
  const hadUser = /^[^@/]+@/.test(s);
  s = s.replace(/^[^@/]+@/, '');             // user@
  // хост срезаем, только если он есть: был протокол/user@ или первый сегмент похож на домен (git.netevia.dev:…)
  if (hadProto || hadUser || /^[^/:]+\.[^/:]+[:/]/.test(s)) s = s.replace(/^[^/:]+(:\d+)?[:/]/, '');
  return s.replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
}

/** URL сабмодулей из текста .gitmodules → нормализованные пути проектов. */
function submoduleProjects(gitmodulesText, baseProjectPath = '') {
  const out = [];
  for (const m of String(gitmodulesText || '').matchAll(/^\s*url\s*=\s*(.+)$/gm)) {
    let u = m[1].trim();
    if (u.startsWith('../') && baseProjectPath) {
      // относительный url — от url основного проекта, как в git: ../x от hq/hq → hq/x
      const parts = baseProjectPath.split('/');
      for (const seg of u.split('/')) {
        if (seg === '..') parts.pop();
        else if (seg && seg !== '.') parts.push(seg);
      }
      u = parts.join('/');
    }
    out.push(normalizeRepoUrl(u));
  }
  return out;
}

/**
 * Ветка уже смержена: HEAD ветки — последний коммит смерженного MR или один из его коммитов.
 * После squash-merge с удалением ветки её коммиты не попадают в целевую ветку, и push заново создал бы ветку
 * и draft MR с теми же коммитами (так появился дубль hq.tests!374 после !338). Новые коммиты после merge — не совпадение.
 * merged — [{ iid, sha, web_url, commits: [sha] }]. Возвращает такой MR или null.
 */
function mergedMrFor(headSha, merged) {
  const h = String(headSha || '').trim();
  if (!h) return null;
  return (merged || []).find((m) => m.sha === h || (m.commits || []).includes(h)) || null;
}

/**
 * Ветка для разработки задачи в одном репозитории. Ветка, чей MR уже смержен, больше не используется: после squash-merge
 * её коммиты не входят в целевую, и новый MR из неё снова принёс бы их (NHQ-6706, переоткрыта после hq!810).
 * Поэтому берём первую свободную из KEY-line, KEY-line-2, KEY-line-3…: без MR или с открытым MR.
 * mrsOf(branch) → MR с этой исходной веткой [{ state, … }]. → { branch, merged } — merged: последний смерженный MR
 * прошлого раунда (или null) с полем branch.
 */
async function freeTaskBranch(base, mrsOf, max = 20) {
  let merged = null;
  for (let n = 1; n <= max; n++) {
    const branch = n === 1 ? base : `${base}-${n}`;
    const mrs = await mrsOf(branch) || [];
    const last = mrs.filter((m) => m.state === 'merged').sort((a, b) => (Date.parse(b.merged_at) || 0) - (Date.parse(a.merged_at) || 0))[0];
    if (!last || mrs.some((m) => m.state === 'opened')) return { branch, merged };
    merged = { ...last, branch };
  }
  throw new Error(`У ветки ${base} уже ${max} смерженных продолжений — проверьте ветки задачи`);
}

/**
 * Порядок пуша веток задачи: сначала сабмодули, потом репозитории, которые на них ссылаются.
 * Иначе указатель сабмодуля в MR родителя какое-то время смотрит на коммит, которого нет на сервере.
 * gitmodules — { [имя репозитория]: текст его .gitmodules }. Остальной порядок не меняется.
 */
function pushOrder(repos, gitmodules = {}) {
  const list = repos || [];
  const subs = new Set();
  for (const parent of list) {
    const inside = submoduleProjects(gitmodules[parent.name], normalizeRepoUrl(parent.gitlab));
    for (const x of list) if (x !== parent && inside.includes(normalizeRepoUrl(x.gitlab))) subs.add(x);
  }
  return [...list.filter((x) => subs.has(x)), ...list.filter((x) => !subs.has(x))];
}

/**
 * Разбор `git status --porcelain=v2`. Сабмодуль, у которого изменился только checkout
 * (в папке другой коммит, чем пин в HEAD; в индексе ничего, внутри правок нет), — не правка без коммита,
 * а рассинхрон: так бывает после слияния, когда пин взят из базы, а папку не обновили.
 * Коммитить его нельзя — откатит пин; push он не мешает. Неотслеживаемое — сборочные хвосты.
 * Возвращает { uncommitted, untracked, submodules: [{ path, pinned }] }.
 */
function parseGitStatus(text) {
  const res = { uncommitted: 0, untracked: 0, submodules: [] };
  for (const line of String(text || '').split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean)) {
    if (line.startsWith('? ')) { res.untracked++; continue; }
    if (line.startsWith('! ') || line.startsWith('#')) continue;
    const f = line.split(' ');
    const [kind, xy, sub] = f;
    if (kind === '1' && xy === '.M' && /^SC\.[.U]$/.test(sub || '')) {
      res.submodules.push({ path: f.slice(8).join(' '), pinned: f[6] });
      continue;
    }
    if (kind === '1' && xy === '.M' && /^S\.\.U$/.test(sub || '')) { res.untracked++; continue; }
    res.uncommitted++;
  }
  return res;
}

// ---------- Время в часовом поясе (для отчёта к дейлику) ----------

/** Части даты в поясе tz: { y, mo, d, h, mi, wd } (wd: 0 = вс). */
function zonedParts(ts, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, wd };
}

/** Локальное время в поясе tz → момент UTC (с учётом перехода на летнее/зимнее время). */
function zonedToUtc(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let ts = guess;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(ts, tz);
    const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    ts = guess - (asUtc - ts);
  }
  return ts;
}

const ymd = (y, mo, d) => `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/**
 * Окно отчёта к дейлику на сегодня (в поясе tz):
 * date — сегодняшняя дата там; due — сегодня в time; from — time предыдущего рабочего дня (в пн — пятница).
 */
function dailyWindow(nowTs, { tz = 'America/New_York', time = '07:00', weekdaysOnly = true } = {}) {
  const [hh, mm] = String(time).split(':').map(Number);
  const t = zonedParts(nowTs, tz);
  const isWorkday = !weekdaysOnly || (t.wd >= 1 && t.wd <= 5);
  // предыдущий (рабочий) день
  let back = 1;
  const wdOf = (n) => new Date(Date.UTC(t.y, t.mo - 1, t.d - n)).getUTCDay();
  while (weekdaysOnly && [0, 6].includes(wdOf(back))) back++;
  const prev = new Date(Date.UTC(t.y, t.mo - 1, t.d - back));
  return {
    date: ymd(t.y, t.mo, t.d),
    isWorkday,
    due: zonedToUtc(t.y, t.mo, t.d, hh, mm, tz),
    from: zonedToUtc(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate(), hh, mm, tz),
    fromDate: ymd(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate()),
  };
}

/** Мои нерешённые треды в MR (тред мой, он resolvable и не решён) — для повторного раунда ревью. */
function myOpenThreads(discussions, me) {
  const out = [];
  for (const d of discussions || []) {
    const n = userNotes(d);
    if (!n.length) continue;
    const f = n[0];
    const l = n[n.length - 1];
    if (f.author?.username !== me || !f.resolvable || f.resolved) continue;
    out.push({ ...threadInfo(d, f, l), severity: findingSeverity(f.body), authorReplied: l.author?.username !== me });
  }
  return out;
}

// critical/major — серьёзность, при которой апрув не предлагаем
const SEV_WORD = '(critical|major|критич\\w*|мажор\\w*)';
const sevKey = (w) => (/^(critical|критич)/i.test(w) ? 'critical' : 'major');

/**
 * Сколько critical/major названо в тексте отчёта ревью или Summary: «1 critical / 2 major», «major: 1», «**major** — 2»,
 * «[major]». По каждой серьёзности — наибольшее найденное число (одно и то же могут назвать дважды).
 */
function severityCounts(text) {
  const s = String(text || '');
  const out = { critical: 0, major: 0 };
  const bump = (w, n) => { const k = sevKey(w); if (n > out[k]) out[k] = n; };
  for (const m of s.matchAll(new RegExp(`(\\d+)\\s*(?:[x×]\\s*)?[*_\`\\[]*\\s*${SEV_WORD}`, 'gi'))) bump(m[2], Number(m[1]));
  for (const m of s.matchAll(new RegExp(`${SEV_WORD}[*_\`\\]]*\\s*(?:[:=—–-]\\s*)?(\\d+)\\b`, 'gi'))) bump(m[1], Number(m[2]));
  // тег без числа: «опубликовано замечание [major] …» — хотя бы одно
  const tags = { critical: 0, major: 0 };
  for (const m of s.matchAll(new RegExp(`\\[${SEV_WORD}\\]`, 'gi'))) tags[sevKey(m[1])]++;
  for (const k of Object.keys(out)) if (tags[k] > out[k]) out[k] = tags[k];
  return out;
}

const NEGATIVE_VERDICT = /request(?:ed)?\s+changes|changes\s+requested|not\s+ready\s+(?:to|for)\s+merge|do\s+not\s+merge|needs?\s+(?:work|changes)|требует\s+доработ|не\s+готов\w*\s+к\s+(?:мерж|слиян)|нельзя\s+мерж/i;

/**
 * Можно ли предлагать апрув после ревью. discussions — треды MR из GitLab, me — мой логин, report — итоговый текст агента.
 * → { open: мои нерешённые треды, reasons: [почему апрув не предлагаем] }. Пустой reasons — можно спросить про апрув.
 * Смотрим не только на мои открытые треды: замечание могло уйти нерезолвабельной заметкой или не опубликоваться,
 * тогда о нём говорят только Summary и отчёт агента.
 */
function approvalBlockers({ discussions = [], me, report = '' }) {
  const reasons = [];
  const open = myOpenThreads(discussions, me);
  if (open.length) reasons.push(`в GitLab не закрыто моих тредов: ${open.length}`);
  // нерешённые critical/major других ревьюеров (/mr-review коллег) — тоже не повод апрувить
  const others = (discussions || []).filter((d) => {
    const n = userNotes(d);
    const f = n[0];
    return f && f.author?.username !== me && f.resolvable && !f.resolved && ['critical', 'major'].includes(findingSeverity(f.body));
  });
  if (others.length) reasons.push(`не закрыто тредов critical/major от других ревьюеров: ${others.length}`);
  const fmt = (c) => [c.critical && `${c.critical} critical`, c.major && `${c.major} major`].filter(Boolean).join(', ');
  const summary = (discussions || []).flatMap((d) => d.notes || [])
    .filter((n) => !n.system && n.author?.username === me && /^mr-review\s+summary/i.test(String(n.body || '').trim()))
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))).pop();
  const sc = severityCounts(summary?.body);
  if (sc.critical || sc.major) reasons.push(`в Summary ревью: ${fmt(sc)}`);
  const rc = severityCounts(report);
  if ((rc.critical || rc.major) && !(sc.critical || sc.major)) reasons.push(`в отчёте ревью: ${fmt(rc)}`);
  if (NEGATIVE_VERDICT.test(String(summary?.body || '')) || NEGATIVE_VERDICT.test(String(report || ''))) reasons.push('вердикт ревью — нужны изменения');
  return { open, reasons };
}

/**
 * Вопросы агента к человеку из итогового текста: строки «QUESTION: …» (так просим отвечать в промптах).
 */
function parseQuestions(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    // QUESTION: …, - QUESTION: …, **QUESTION**: …, **QUESTION:** …
    const m = line.match(/^\s*(?:[-*]\s+)?\**QUESTION\**\s*:\s*\**\s*(.+)$/i);
    if (m && m[1].trim()) out.push(m[1].trim());
  }
  return out;
}

// Компонент Jira «нет деплоя»: по правилу проекта не ставится вместе с другими
const NO_DEPLOY = 'No deploy';

/**
 * Строка «COMPONENTS: A; B» из отчёта агента → имена из списка компонентов проекта (регистр, кавычки и
 * разметка не важны, неизвестные отбрасываются). Берётся последняя такая строка. null — строки нет.
 */
function parseComponents(text, available) {
  let last = null;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*(?:[-*]\s+)?[`*]*COMPONENTS[`*]*\s*:\s*(.*)$/i);
    if (m) last = m[1];
  }
  if (last === null) return null;
  const byLower = new Map((available || []).map((n) => [String(n).toLowerCase(), n]));
  const out = [];
  for (const raw of last.split(/[;,]/)) {
    const n = byLower.get(raw.replace(/[`*"«»']/g, '').trim().toLowerCase());
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Что поменять в компонентах задачи: только добавляем (чужие компоненты не снимаем).
 * Реальные компоненты вытесняют «No deploy»; «No deploy» ставится только на задачу без компонентов.
 * → { add: [], remove: [] }
 */
function planComponents(current, picked) {
  const cur = current || [];
  const real = (picked || []).filter((n) => n !== NO_DEPLOY);
  if (real.length) {
    return { add: real.filter((n) => !cur.includes(n)), remove: cur.includes(NO_DEPLOY) ? [NO_DEPLOY] : [] };
  }
  if ((picked || []).includes(NO_DEPLOY) && !cur.length) return { add: [NO_DEPLOY], remove: [] };
  return { add: [], remove: [] };
}

/**
 * Разбор ответа `claude -p "/usage"`: строки вида «Current session: 37% used · resets Dec 14, 3:30pm (Europe/Kyiv)».
 * → { limits: [{ key, label, used, left, resets }], details }
 */
function parseUsage(text) {
  const limits = [];
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    // «Current session: 67% used · 3h 42m of 5h · resets Dec 15, 8pm» — между «used» и «resets» могут быть и другие части
    const m = line.match(/^\s*(Current [^:]+):\s*(\d+(?:\.\d+)?)%\s*used\b(.*)$/i);
    if (!m) continue;
    const r = m[3].match(/(?:^|[·•]|\s-)\s*resets\s+([^·•]+)/i);
    m[3] = r ? r[1] : '';
    const raw = m[1].trim();
    const used = Math.min(100, Math.round(parseFloat(m[2])));
    let label = raw;
    let key = raw.toLowerCase();
    if (/^current session$/i.test(raw)) { label = 'Сессия (5 ч)'; key = 'session'; }
    else {
      const w = raw.match(/^current week\s*\(([^)]+)\)$/i);
      if (w) {
        const model = w[1].trim();
        label = /^all models$/i.test(model) ? 'Неделя, все модели' : `Неделя, ${model}`;
        key = /^all models$/i.test(model) ? 'week' : `week:${model.toLowerCase()}`;
      }
    }
    limits.push({ key, label, used, left: 100 - used, resets: m[3] ? m[3].trim() : '' });
  }
  const i = lines.findIndex((l) => /contributing to your (limits|usage)/i.test(l));
  const details = i >= 0 ? lines.slice(i).join('\n').trim() : '';
  return { limits, details };
}

/**
 * Ответ планировщика: JSON (можно в ```json …```) с волнами задач, которые можно делать параллельно.
 * Приводит к виду { waves: [{ tasks, reason }], tasks: { KEY: {...} }, conflicts: [{ tasks, reason }], notes }
 * и гарантирует, что каждая задача из keys попала ровно в одну волну.
 */
function parsePlan(text, keys = []) {
  const s = String(text || '');
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  let raw = fenced ? fenced[1] : s;
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('Claude не вернул план в формате JSON');
  raw = raw.slice(a, b + 1);
  let j;
  try { j = JSON.parse(raw); } catch (e) { throw new Error(`План не разобрался как JSON: ${e.message}`); }
  const known = new Set(keys.map((k) => String(k).toUpperCase()));
  const seen = new Set();
  const waves = [];
  for (const w of Array.isArray(j.waves) ? j.waves : []) {
    const tasks = (Array.isArray(w.tasks) ? w.tasks : []).map((k) => String(k).toUpperCase())
      .filter((k) => (!known.size || known.has(k)) && !seen.has(k) && seen.add(k));
    if (tasks.length) waves.push({ tasks, reason: String(w.reason || '') });
  }
  const missing = [...known].filter((k) => !seen.has(k));
  if (missing.length) waves.push({ tasks: missing, reason: 'Claude не распределил эти задачи — проверь вручную' });
  const conflicts = (Array.isArray(j.conflicts) ? j.conflicts : [])
    .map((c) => ({ tasks: (c.tasks || []).map((k) => String(k).toUpperCase()), reason: String(c.reason || '') }))
    .filter((c) => c.tasks.length >= 2);
  const tasks = {};
  for (const [k, v] of Object.entries(j.tasks || {})) {
    const model = String(v?.model || '').toLowerCase();
    tasks[String(k).toUpperCase()] = {
      summary: String(v?.summary || ''), areas: Array.isArray(v?.areas) ? v.areas.map(String) : [],
      size: String(v?.size || ''), risk: String(v?.risk || ''),
      level: String(v?.level || '').toUpperCase(),
      model: ['sonnet', 'opus', 'haiku'].includes(model) ? model : '',
      modelReason: String(v?.modelReason || ''),
      questions: (Array.isArray(v?.questions) ? v.questions : []).map(String).filter((q) => q.trim()),
    };
  }
  return { waves, conflicts, tasks, notes: String(j.notes || '') };
}

/**
 * Новые замечания ревью, которые агент не опубликовал, а вернул на решение человеку:
 * блок ```json {"findings":[{severity,file,line,title,body}]}```. Нет блока → null (агент работал в обычном режиме).
 */
function parseFindings(text) {
  const s = String(text || '');
  const blocks = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  for (const b of blocks.reverse()) {
    if (!/"findings"/.test(b)) continue;
    try {
      const j = JSON.parse(b.slice(b.indexOf('{'), b.lastIndexOf('}') + 1));
      return (Array.isArray(j.findings) ? j.findings : []).map((f) => ({
        severity: String(f.severity || '').toLowerCase(),
        file: String(f.file || ''),
        line: f.line ? Number(f.line) : null,
        title: String(f.title || ''),
        body: String(f.body || ''),
      })).filter((f) => f.title || f.body);
    } catch { /* следующий блок */ }
  }
  return null;
}

/** Переход «в работу» из списка переходов Jira: по целевому статусу (у NHQ переход зовётся «Ход запуска»). */
function pickInProgress(list) {
  return (list || []).find((x) => /^(в работе|in progress)$/i.test(x.to || ''))
    || (list || []).find((x) => x.toCategory === 'indeterminate' && !/review|testing|merge/i.test(x.to || ''))
    || null;
}

/**
 * Поля экрана перехода Jira (expand=transitions.fields), которые приложение умеет показать: выпадающий список,
 * флажки, число, строка, каскадный список (только верхний уровень). Обязательное «Решение» без значения
 * подставляем первым вариантом («Готово»), как окно перехода в самой Jira: у NHQ переход в Code Review Level 1
 * всегда ставит resolution = Done, а без него валидатор отказывает с общим текстом про test data / QA handoff.
 * Пользователей, ссылки и служебные поля не показываем: Jira оставит их текущие значения.
 * current — текущие значения полей задачи.
 * → [{ key, name, required, kind: 'select'|'multi'|'number'|'text', options: [{ id, label }], value }]
 */
function transitionFormFields(fields, current = {}) {
  const out = [];
  for (const [key, f] of Object.entries(fields || {})) {
    if (!f || !(f.operations || []).includes('set')) continue;
    const t = f.schema?.type, items = f.schema?.items;
    const options = (f.allowedValues || []).map((o) => ({ id: String(o.id), label: o.value ?? o.name ?? String(o.id) }));
    const cur = (current || {})[key];
    let kind = null, value = '';
    if (['option', 'option-with-child', 'resolution', 'priority'].includes(t) && options.length) { kind = 'select'; value = cur?.id ? String(cur.id) : (key === 'resolution' && f.required ? options[0].id : ''); }
    else if (t === 'array' && items === 'option' && options.length) { kind = 'multi'; value = Array.isArray(cur) ? cur.map((o) => String(o.id)) : []; }
    else if (t === 'number') { kind = 'number'; value = cur == null ? '' : String(cur); }
    else if (t === 'string') { kind = 'text'; value = typeof cur === 'string' ? cur : ''; }
    if (!kind) continue;
    out.push({ key, name: f.name || key, required: !!f.required, kind, options, value });
  }
  return out;
}

/** Тело fields для POST /transitions из формы: пустые поля не шлём, чтобы не стирать значения в Jira. */
function transitionFieldsPayload(form, values = {}) {
  const body = {};
  for (const f of form || []) {
    const v = values[f.key] ?? f.value;
    if (f.kind === 'multi') { if (Array.isArray(v) && v.length) body[f.key] = v.map((id) => ({ id: String(id) })); continue; }
    if (v === '' || v == null) continue;
    if (f.kind === 'select') body[f.key] = { id: String(v) };
    else if (f.kind === 'number') { const n = Number(String(v).replace(',', '.')); if (Number.isFinite(n)) body[f.key] = n; }
    else body[f.key] = String(v);
  }
  return body;
}

/** Обязательные поля формы перехода, которые не заполнены. → [name] */
function transitionMissing(form, values = {}) {
  return (form || []).filter((f) => f.required).filter((f) => {
    const v = values[f.key] ?? f.value;
    return f.kind === 'multi' ? !(Array.isArray(v) && v.length) : (v === '' || v == null);
  }).map((f) => f.name);
}

/** Ревью задачи коллеги — отдельный чат `review:KEY`; всё по своей задаче идёт в один чат задачи. */
/** Этап чата задачи по виду задания: план / разработка (линии, конфликт, замечания, сообщения) / ревью (саморевью). */
const TASK_STAGES = ['план', 'разработка', 'ревью'];
function stageOfJob(kind) {
  if (kind === 'plan') return 'план';
  if (kind === 'review' || kind === 'publish') return 'ревью';
  if (['task', 'conflict', 'threads', 'reviewfix', 'imported'].includes(kind)) return 'разработка';
  return null;
}
/** Добавить этап в список этапов чата (порядок: план, разработка, ревью). */
function withStage(stages, stage) {
  const set = new Set([...(stages || []), ...(stage ? [stage] : [])]);
  return TASK_STAGES.filter((x) => set.has(x));
}
/**
 * Этапы, которые уже прошёл чат задачи, — для чатов без r.stages (сведённых из старых запусков 0.1.56):
 * по плану, линиям/репозиториям/подключённой сессии, сессиям саморевью и разделителям сведённого лога.
 */
function taskStages(r, log) {
  let st = r.stages || [];
  if (r.planAsk || r.kind === 'plan' || r.jobKind === 'plan') st = withStage(st, 'план');
  if (r.lines?.length || r.repos?.length || r.imported) st = withStage(st, 'разработка');
  if (r.reviewSessions?.length || ['review', 'publish'].includes(r.jobKind)) st = withStage(st, 'ревью');
  for (const e of log || []) {
    const m = e.kind === 'info' && /^— раньше отдельный чат: (.+) —$/.exec(e.text || '');
    if (!m) continue;
    st = withStage(st, m[1] === 'план' ? 'план' : m[1] === 'саморевью' ? 'ревью' : 'разработка');
  }
  return st;
}

function isColleagueReview(r) {
  return r?.line === 'review' && !r.self;
}

/** Чем занят чат задачи сейчас (или чем был занят последним): для подписей и причин. */
function runJobLabel(r) {
  if (!r) return '';
  if (isColleagueReview(r)) return 'ревью';
  const k = r.kind || r.jobKind;
  if (k === 'plan' || r.line === 'plan') return 'план';
  if (k === 'review' || k === 'publish' || r.line === 'review') return 'саморевью';
  if (k === 'conflict') return 'конфликт';
  if (k === 'threads' || k === 'reviewfix') return 'замечания';
  return r.line || (r.imported ? 'Claude Code' : 'задача');
}

/** Готовый план ждёт решения о публикации, и по задаче сейчас не работают и разработка по нему не начата — то же, что planWaits в src/devpick.mjs. */
function planWaits(r) {
  return r?.planAsk?.state === 'ask' && r.planOpen !== false && !["running", "preparing", "queued"].includes(r.status);
}

/**
 * Почему по задаче нельзя начать новую разработку: в чате задачи Claude уже работает, в очереди
 * или ждёт ответа. План (его проверяет pickTaskPlan) и ревью коллег не мешают. runs — запуски задачи. → текст причины или null.
 */
function devBusy(runs) {
  const r = (runs || []).find((x) => !isColleagueReview(x) && (x.kind || (x.line === 'plan' ? 'plan' : '')) !== 'plan'
    && (x.needsAnswer || ["running", "preparing", "queued"].includes(x.status)));
  if (!r) return null;
  return r.needsAnswer ? `Claude ждёт ответа в чате задачи (${runJobLabel(r)})` : `Claude уже работает по задаче (${runJobLabel(r)}) — открой её чат`;
}

const DEV_LINE = (l) => !!l && l !== 'plan' && l !== 'review' && !/^cc-/.test(l);
const runRole = (r) => (r.line === 'plan' ? 'plan' : r.line === 'review' ? 'review' : r.imported ? 'imported' : 'dev');
const runTime = (r) => r.updatedAt || r.createdAt || 0;
const newest = (xs) => [...xs].sort((a, b) => runTime(b) - runTime(a))[0] || null;

/**
 * Старые записи runs.json → один чат на задачу. Раньше у задачи были отдельные запуски `KEY@hq`, `KEY@dev`,
 * `KEY@plan`, `KEY@cc-…` (подключённая сессия) и `review:KEY` (саморевью) — каждый со своей сессией Claude.
 * Теперь запуск задачи один, id = KEY. Лог — подряд по запускам с разделителями; продолжается сессия
 * последней разработки (иначе — плана); сессии саморевью шли в клонах, их продолжить из чата задачи нельзя.
 * Ревью задач коллег (`review:KEY` без self) остаются как есть. maxLog — предел записей лога.
 */
function mergeTaskRuns(runs, maxLog = 2000) {
  const out = [];
  const groups = new Map();
  for (const r of runs || []) {
    if (!r?.key || isColleagueReview(r)) { out.push(r); continue; }
    if (!groups.has(r.key)) groups.set(r.key, []);
    groups.get(r.key).push(r);
  }
  for (const [key, list] of groups) {
    if (list.length === 1 && list[0].id === key) out.push(list[0]);
    else out.push(mergeTaskGroup(key, list, maxLog));
  }
  return out;
}

function mergeTaskGroup(key, list, maxLog) {
  const byTime = [...list].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const base = list.find((x) => x.id === key) || null;
  const withSession = list.filter((x) => x.sessionId && (x === base || runRole(x) !== 'review'));
  const primary = newest(withSession.filter((x) => x === base || runRole(x) !== 'plan')) || newest(withSession) || base || newest(list);
  const plan = list.find((x) => x !== base && runRole(x) === 'plan') || null;
  const review = newest(list.filter((x) => x !== base && runRole(x) === 'review'));
  const latest = newest(list);
  const lines = [...new Set(byTime.flatMap((x) => x.lines || (DEV_LINE(x.line) ? [x.line] : [])))];
  const repos = [];
  for (const x of byTime) {
    if (x !== base && (runRole(x) === 'plan' || runRole(x) === 'review')) continue;
    for (const repo of x.repos || []) {
      if (repos.some((y) => y.worktree === repo.worktree)) continue;
      repos.push({ ...repo, line: repo.line || (DEV_LINE(x.line) ? x.line : null) });
    }
  }
  const label = (x) => ({ plan: 'план', review: 'саморевью', imported: 'сессия Claude Code' }[runRole(x)] || `разработка (${x.line})`);
  let log = [];
  for (const x of byTime) {
    if (x !== base) log.push({ t: x.log?.[0]?.t || x.createdAt || 0, kind: 'info', text: `— раньше отдельный чат: ${label(x)} —` });
    log.push(...(x.log || []));
  }
  if (list.length > 1 || !base) {
    log.push({ t: runTime(latest), kind: 'info', text: `Чаты задачи сведены в один: дальше всё по ${key} — здесь, в одной сессии Claude${primary?.sessionId && runRole(primary) !== 'review' ? ` (продолжается сессия: ${primary === base ? 'задачи' : label(primary)})` : ''}.` });
  }
  if (log.length > maxLog) log = log.slice(log.length - maxLog);
  const keepSession = primary && (primary === base || runRole(primary) !== 'review');
  const pick = (field, ...from) => { for (const x of from) if (x && x[field] != null) return x[field]; return undefined; };
  const sum = (f) => list.reduce((a, x) => a + (x[f] || 0), 0);
  const mrLinks = [];
  for (const x of byTime) for (const m of x.mrLinks || []) if (m?.url && !mrLinks.some((y) => y.url === m.url)) mrLinks.push(m);
  const merged = {
    ...(keepSession ? primary : {}),
    id: key, key, task: true, self: true,
    summary: pick('summary', newest(list.filter((x) => x.summary))) || '',
    line: lines[lines.length - 1] || null,
    lines,
    dir: (keepSession && primary.dir) || base?.dir || null,
    cwd: keepSession ? (primary.cwd || primary.dir || null) : null,
    sessionId: keepSession ? primary.sessionId || null : null,
    context: keepSession ? primary.context || null : null,
    imported: keepSession ? primary.imported || null : null,
    status: keepSession ? primary.status : (latest.status === 'idle' ? 'idle' : 'done'),
    kind: keepSession ? primary.kind : latest.kind,
    jobKind: keepSession ? primary.jobKind : latest.jobKind,
    repos,
    log,
    lastText: latest.lastText || '',
    createdAt: Math.min(...list.map((x) => x.createdAt || Infinity).filter(Number.isFinite), Date.now()),
    updatedAt: Math.max(...list.map(runTime)),
    finishedAt: Math.max(0, ...list.map((x) => x.finishedAt || 0)) || undefined,
    costUsd: sum('costUsd'),
    agentMs: sum('agentMs'),
    mrLinks,
    permissionAsks: byTime.flatMap((x) => x.permissionAsks || []),
    planAsk: pick('planAsk', base, plan) ?? null,
    planComment: pick('planComment', base, plan),
    planRepos: pick('planRepos', base, plan),
    planLine: pick('planLine', base, plan),
    reviewResults: pick('reviewResults', base, review),
    reviewModes: pick('reviewModes', base, review),
    reviewSessions: pick('reviewSessions', base, review),
    findingAsks: pick('findingAsks', base, review),
    approvalAsks: pick('approvalAsks', base, review),
    reviewEffort: pick('reviewEffort', base) ?? pick('effort', review),
    formerIds: [...new Set([...(base?.formerIds || []), ...list.map((x) => x.id).filter((id) => id !== key)])],
    formerDirs: [...new Set([...(base?.formerDirs || []), ...list.filter((x) => x !== base && x.dir && runRole(x) !== 'imported').map((x) => x.dir)])],
    queue: [],
  };
  delete merged.chatRef;
  delete merged.effort;
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  return merged;
}

/** Для агента: обращаться к разработчику без рода (одной строкой, без %: идёт через cmd.exe). */
const NEUTRAL_NOTE = 'When you write to the developer in Russian, use gender-neutral wording: never guess their gender, avoid gendered past-tense verbs and adjectives about them (write «изменения готовы», «проверь, пожалуйста», «нужно проверить» instead of «ты сделал(а)», «ты прав(а)», «сам(а)»).';

/** Аргумент для cmd.exe (shell: true на Windows). */
function quoteCmdArg(a) {
  const s = String(a);
  if (/^[A-Za-z0-9_\-.:/\\=]+$/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

// ── Учёт времени Claude для Tempo ──────────────────────────────────────────

/** Виды работы Claude → названия значений атрибута Tempo. */
const CLAUDE_ACTIVITIES = {
  research: 'Claude AI Research',
  review: 'Claude AI Code review',
  development: 'Claude AI Development',
  testing: 'Claude AI Testing',
};

/** Команда Bash запускает тесты? (её время идёт в «Testing», а не в «Development») */
function isTestCommand(cmd) {
  return /(^|[\s;&|(])(dotnet(\.exe)?\s+test|(npm|yarn|pnpm)(\.cmd)?\s+(run\s+)?test|npx(\.cmd)?\s+(jest|vitest|playwright\s+test|mocha)|jest|vitest|pytest|go\s+test|mvn\w*\s+(\S+\s+)*test|gradlew?\w*\s+(\S+\s+)*test|node\s+--test)\b/i.test(String(cmd || ''));
}

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/**
 * Часы одного запуска Claude: делят фактическое время по видам работы.
 * main — основной вид (development | review); researchFirst — до первой правки файла идёт «Research»;
 * splitTesting — время команд с тестами уходит в «Testing».
 * onEvent получает разобранные строки stream-json, finish возвращает { вид: мс }.
 */
function createActivityClock(main, { researchFirst = false, splitTesting = false } = {}, start = Date.now()) {
  let phase = researchFirst ? 'research' : main;
  let phaseStart = start;
  const acc = {};
  const testByPhase = {};
  const tests = new Map();
  const add = (o, k, ms) => { if (ms > 0) o[k] = (o[k] || 0) + ms; };
  return {
    onEvent(ev, now = Date.now()) {
      if (ev?.type === 'assistant') {
        for (const c of ev.message?.content || []) {
          if (c.type !== 'tool_use') continue;
          if (phase === 'research' && EDIT_TOOLS.has(c.name)) { add(acc, 'research', now - phaseStart); phase = main; phaseStart = now; }
          if (splitTesting && c.name === 'Bash' && isTestCommand(c.input?.command)) tests.set(c.id, now);
        }
      } else if (ev?.type === 'user') {
        for (const c of ev.message?.content || []) {
          if (c.type === 'tool_result' && tests.has(c.tool_use_id)) {
            add(testByPhase, phase, now - tests.get(c.tool_use_id));
            tests.delete(c.tool_use_id);
          }
        }
      }
    },
    finish(now = Date.now()) {
      for (const t of tests.values()) add(testByPhase, phase, now - t);
      tests.clear();
      add(acc, phase, now - phaseStart);
      for (const [p, ms] of Object.entries(testByPhase)) {
        const moved = Math.min(ms, acc[p] || 0);
        acc[p] -= moved;
        if (!acc[p]) delete acc[p];
        add(acc, 'testing', moved);
      }
      return acc;
    },
  };
}

/** Дата YYYY-MM-DD и время HH:mm:ss в локальном поясе компьютера. */
function localDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function localTime(ms) {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

/**
 * Найти в атрибутах Tempo (GET /work-attributes) список со значениями «Claude AI …».
 * Возвращает { key, name, values: { вид: значение }, missing: [названия] } или null.
 */
function matchClaudeAttribute(attrs) {
  let best = null;
  for (const a of attrs || []) {
    if (a.type !== 'STATIC_LIST') continue;
    const entries = (a.values || []).map((v) => ({ value: v, label: a.names?.[v] || v }));
    const values = {};
    for (const [kind, title] of Object.entries(CLAUDE_ACTIVITIES)) {
      const hit = entries.find((e) => norm(e.label) === norm(title) || norm(e.value) === norm(title));
      if (hit) values[kind] = hit.value;
    }
    const n = Object.keys(values).length;
    if (n && (!best || n > Object.keys(best.values).length)) {
      best = { key: a.key, name: a.name, values, missing: Object.entries(CLAUDE_ACTIVITIES).filter(([k]) => !values[k]).map(([, t]) => t), options: entries };
    }
  }
  return best;
}


/**
 * Все виды работы для ручного списания: сначала «Claude AI …» (research / review / development / testing),
 * потом остальные значения того же атрибута Tempo — как «attr:<значение>».
 * m — результат matchClaudeAttribute или null (тогда только виды Claude с их названиями).
 */
function activityChoices(m) {
  const opts = m?.options || [];
  const claude = Object.entries(CLAUDE_ACTIVITIES)
    .filter(([k]) => !m || m.values?.[k])
    .map(([k, t]) => ({ activity: k, label: opts.find((o) => o.value === m?.values?.[k])?.label || t }));
  const used = new Set(Object.values(m?.values || {}));
  const other = opts.filter((o) => !used.has(o.value)).map((o) => ({ activity: 'attr:' + o.value, label: o.label }));
  return [...claude, ...other];
}

/** Значение атрибута Tempo для вида работы: вид Claude или «attr:<значение>» из списка атрибута; иначе null. */
function activityValue(m, activity) {
  const a = String(activity || '');
  if (CLAUDE_ACTIVITIES[a]) return m?.values?.[a] || null;
  if (!a.startsWith('attr:')) return null;
  const v = a.slice(5);
  return (m?.options || []).some((o) => o.value === v) ? v : null;
}

/** Временный сбой Tempo: шлюз (502/503/504) или сеть (0) — ответа самого Tempo нет. */
function isTempoTransient(status) { return [0, 502, 503, 504].includes(status); }

/** Текст ошибки Tempo для человека: без HTML-страницы шлюза, из JSON — только сообщения. */
function tempoErrorText(status, text) {
  const raw = String(text || '').trim();
  if (status === 0) return `Нет связи с Tempo${raw ? ` (${raw})` : ''}`;
  if (isTempoTransient(status)) return `Tempo временно недоступен (${status})`;
  let msg = raw;
  try {
    const j = JSON.parse(raw);
    msg = (j.errors || []).map((e) => e?.message).filter(Boolean).join('; ') || j.message || raw;
  } catch { if (/^\s*<(!doctype|html|\?xml)/i.test(raw)) msg = ''; }
  return `Tempo ${status}${msg ? `: ${String(msg).slice(0, 300)}` : ''}`;
}

/** Значения атрибутов ворклога Tempo: в ответе GET это { values: [{ key, value }] }, в теле POST/PUT — массив. */
function worklogAttrs(w) {
  const a = w?.attributes;
  return Array.isArray(a) ? a : (a?.values || []);
}

/**
 * Свой ворклог в той же задаче за ту же дату с тем же видом работы (значением атрибута) —
 * к нему дописывается время вместо новой записи. Другой вид работы или без атрибута не подходит.
 */
function findMergeableWorklog(worklogs, { issueId, accountId, date, attrKey, value }) {
  return (worklogs || []).find((w) =>
    String(w.issue?.id ?? w.issueId) === String(issueId)
    && (w.author?.accountId ?? w.authorAccountId) === accountId
    && w.startDate === date
    && worklogAttrs(w).some((a) => a.key === attrKey && a.value === value)) || null;
}

/** Тело PUT /worklogs/{id}: прежняя запись + добавленные секунды; комментарий дописывается, если новый. */
function mergedWorklogBody(w, { seconds, description }) {
  const add = Math.round(seconds);
  const old = String(w.description || '').trim();
  const extra = String(description || '').trim();
  const body = {
    issueId: Number(w.issue?.id ?? w.issueId), authorAccountId: w.author?.accountId ?? w.authorAccountId,
    timeSpentSeconds: (Number(w.timeSpentSeconds) || 0) + add,
    startDate: w.startDate, startTime: w.startTime || '09:00:00',
    description: !extra || old.includes(extra) ? old : (old ? old + '\n' + extra : extra),
    attributes: worklogAttrs(w).map(({ key, value }) => ({ key, value })),
  };
  // оплачиваемое время трогаем, только если оно у записи отличалось от потраченного
  if (w.billableSeconds != null && Number(w.billableSeconds) !== Number(w.timeSpentSeconds)) body.billableSeconds = Number(w.billableSeconds) + add;
  return body;
}

/** Даты ГГГГ-ММ-ДД с from по to включительно (не больше 62 дней). */
function datesBetween(from, to) {
  const out = [];
  const end = Date.parse(to + 'T00:00:00Z');
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= end && out.length < 62; t += 86400000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/**
 * Табель как в Tempo: задачи × дни за период, итог дня, норма по графику и сколько не затрекано.
 *  dates     — дни периода;
 *  schedule  — [{ date, requiredSeconds, type }] из графика Tempo или null (графика нет — норма fallbackSec в будни);
 *  worklogs  — мои записи Tempo: [{ issueId, startDate, timeSpentSeconds, description, attributes }];
 *  issues    — { issueId: { key, summary } } из Jira;
 *  claudeAttr— { key, values } атрибута «Claude AI …» или null — чтобы отметить время Claude;
 *  today     — сегодняшняя дата: «не затрекано» считается только по прошедшим дням и сегодня.
 */
function buildTimesheet({ dates = [], schedule = null, worklogs = [], issues = {}, claudeAttr = null, fallbackSec = 28800, today = '' } = {}) {
  const sched = {};
  for (const d of schedule || []) sched[d.date] = d;
  const claudeValues = new Set(Object.values(claudeAttr?.values || {}));
  const inPeriod = new Set(dates);
  const rows = {};
  const daySec = {};
  const dayEntries = {};
  for (const w of worklogs || []) {
    const date = w.startDate;
    if (!inPeriod.has(date)) continue;
    const id = String(w.issue?.id ?? w.issueId ?? '');
    const sec = Number(w.timeSpentSeconds) || 0;
    const info = issues[id] || {};
    const key = info.key || `#${id}`;
    const r = rows[key] ||= { key, summary: info.summary || '', sec: {}, claudeSec: 0, notes: {} };
    r.sec[date] = (r.sec[date] || 0) + sec;
    const isClaude = !!claudeAttr && worklogAttrs(w).some((a) => a.key === claudeAttr.key && claudeValues.has(a.value));
    if (isClaude) r.claudeSec += sec;
    const note = String(w.description || '').trim();
    if (note) (r.notes[date] ||= []).push(note);
    (dayEntries[date] ||= []).push({ id: w.tempoWorklogId ?? null, key, summary: info.summary || '', note, min: Math.round(sec / 60), claude: isClaude, start: w.startTime || '' });
    daySec[date] = (daySec[date] || 0) + sec;
  }
  const days = dates.map((date) => {
    const s = sched[date];
    const wd = new Date(date + 'T00:00:00Z').getUTCDay();
    const normSec = schedule ? (s ? Number(s.requiredSeconds) || 0 : 0) : (wd === 0 || wd === 6 ? 0 : fallbackSec);
    const normMin = Math.round(normSec / 60);
    const loggedMin = Math.round((daySec[date] || 0) / 60);
    const past = !today || date <= today;
    return {
      date, weekday: wd, normMin, loggedMin, type: s?.type || '', past, today: date === today,
      entries: (dayEntries[date] || []).sort((a, b) => a.start.localeCompare(b.start)).map(({ start, ...e }) => e),
      missingMin: past ? Math.max(0, normMin - loggedMin) : 0,
      overMin: Math.max(0, loggedMin - normMin),
    };
  });
  const list = Object.values(rows).map((r) => {
    const cells = Object.fromEntries(Object.entries(r.sec).map(([d, s]) => [d, Math.round(s / 60)]));
    const totalMin = Math.round(Object.values(r.sec).reduce((n, s) => n + s, 0) / 60);
    return { key: r.key, summary: r.summary, cells, totalMin, claudeMin: Math.round(r.claudeSec / 60), notes: r.notes };
  }).sort((a, b) => b.totalMin - a.totalMin || a.key.localeCompare(b.key));
  const sum = (f) => days.reduce((n, d) => n + f(d), 0);
  return {
    days, rows: list,
    totals: {
      loggedMin: sum((d) => d.loggedMin),
      normMin: sum((d) => d.normMin),
      normToDateMin: sum((d) => (d.past ? d.normMin : 0)),
      missingMin: sum((d) => d.missingMin),
      overMin: sum((d) => d.overMin),
      missingDays: days.filter((d) => d.missingMin > 0).length,
    },
  };
}

/** Имя вложения для диска: без путей и запрещённых в Windows символов, не длиннее 120. */
function safeFileName(name, fallback = 'file') {
  let n = String(name || '').split(/[\\/]/).pop().replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = '_' + n;
  if (!n) n = fallback;
  if (n.length > 120) { const ext = (n.match(/\.[^.]{1,10}$/) || [''])[0]; n = n.slice(0, 120 - ext.length) + ext; }
  return n;
}

/** Сообщение агенту с вложениями: текст пользователя + список путей, которые надо прочитать. */
function withAttachments(message, paths) {
  const text = String(message || '').trim();
  if (!paths?.length) return text;
  const list = paths.map((p) => '- ' + p).join('\n');
  return [text || 'Посмотри приложенные файлы.', '', 'Attached files (read them with the Read tool; images are viewable too):', list].join('\n');
}

// План задачи (кнопка «Составить план»): агент выводит его между маркерами, в Jira его публикует приложение
const TASK_PLAN_START = '=== PLAN ===';
const TASK_PLAN_END = '=== END PLAN ===';

/** Текст плана между маркерами (последний блок) или null. Незакрытый блок — до конца текста. */
function extractTaskPlan(text) {
  const s = String(text || '');
  const a = s.lastIndexOf(TASK_PLAN_START);
  if (a < 0) return null;
  const rest = s.slice(a + TASK_PLAN_START.length);
  const b = rest.indexOf(TASK_PLAN_END);
  const body = (b < 0 ? rest : rest.slice(0, b)).replace(/^\s*\n/, '').trimEnd();
  return body.trim() ? body : null;
}

/**
 * План из нескольких ответов одного запуска: берём последний ответ, где план есть.
 * Claude в одном `-p` может ответить дважды (после плана закончилась фоновая задача — короткий ответ без плана),
 * и тогда в последнем ответе плана нет, хотя он уже выведен (NHQ-6986).
 */
function lastTaskPlan(texts) {
  for (let k = (texts || []).length - 1; k >= 0; k--) {
    const p = extractTaskPlan(texts[k]);
    if (p) return p;
  }
  return null;
}

// Подпись под планом, который ThreadWork публикует комментарием в Jira: по ней план находится снова
const TASK_PLAN_SIGNATURE = '_Prepared with Claude Code via ThreadWork._';

/**
 * Последний план задачи среди комментариев Jira (API v2, тело — wiki-разметка) по подписи ThreadWork.
 * → { text, at, id } без подписи и разделителя `----` перед ней, или null.
 */
function findJiraPlan(comments, signature = TASK_PLAN_SIGNATURE) {
  const list = (comments || []).filter((c) => String(c?.body || '').includes(signature));
  if (!list.length) return null;
  const c = list.reduce((a, b) => (Date.parse(b.created || 0) >= Date.parse(a.created || 0) ? b : a));
  const body = String(c.body);
  const text = body.slice(0, body.lastIndexOf(signature)).replace(/\s*-{4,}\s*$/, '').trim();
  return text ? { text, at: Date.parse(c.created || 0) || 0, id: c.id || null } : null;
}

/**
 * Какой план брать в разработку. planRun — чат задачи `KEY` (или null), jiraPlan — из findJiraPlan.
 * План из сессии годен, когда в нём нет открытых вопросов (опубликован, ждёт решения о публикации
 * или от публикации отказались); из двух годных берётся более свежий. Пока план составляется или
 * ждёт ответа на вопросы — разработку не начинаем, даже если в Jira лежит старый план.
 * → { ok: true, source: 'session'|'jira', text, at, published } | { ok: false, reason }
 */
function pickTaskPlan(planRun, jiraPlan) {
  const ask = planRun?.planAsk;
  // в чате задачи идёт или ждёт ответа не план (разработка, саморевью) — это не про план
  const planJob = !!planRun && (planRun.kind || 'plan') === 'plan';
  if (planJob && ['queued', 'preparing', 'running'].includes(planRun.status)) return { ok: false, reason: 'busy' };
  if ((planJob && planRun.needsAnswer) || ask?.state === 'draft') return { ok: false, reason: 'questions' };
  const local = ask?.text && ['ask', 'published', 'declined'].includes(ask.state)
    ? { ok: true, source: 'session', text: ask.text, at: ask.at || 0, published: ask.state === 'published' } : null;
  const jira = jiraPlan?.text ? { ok: true, source: 'jira', text: jiraPlan.text, at: jiraPlan.at || 0, published: true } : null;
  if (local && jira) return jira.at > (ask.publishedAt || local.at) ? jira : local;
  return local || jira || { ok: false, reason: 'none' };
}

/** Строки таблицы Markdown `| a | b |` → ячейки. */
function mdCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/** Инлайн-разметка Markdown → Jira wiki: **b** → *b*, `x` → {{x}}, [t](u) → [t|u], ~~s~~ → -s-. */
function mdInline(text) {
  const codes = [];
  let t = String(text).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '[$1|$2]')
    .replace(/\*\*([^*]+)\*\*/g, '\u0001$1\u0001')
    .replace(/__([^_]+)__/g, '\u0001$1\u0001')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, '$1_$2_')
    .replace(/~~([^~]+)~~/g, '-$1-')
    .replace(/\u0001/g, '*');
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => `{{${codes[+i].replace(/([{}])/g, '\\$1')}}}`);
}

/** Markdown плана → разметка Jira wiki (REST API v2 комментариев). */
function markdownToJiraWiki(md) {
  const out = [];
  let inCode = false;
  for (const line of String(md || '').replace(/\r\n/g, '\n').split('\n')) {
    const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fence) {
      out.push(inCode ? '{code}' : (fence[1] ? `{code:${fence[1]}}` : '{code}'));
      inCode = !inCode;
      continue;
    }
    if (inCode) { out.push(line); continue; }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { out.push(`h${m[1].length}. ${mdInline(m[2].replace(/\s*#+\s*$/, ''))}`); continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = mdCells(line);
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) {
        // разделитель под заголовком: предыдущая строка таблицы — заголовок
        const prev = out[out.length - 1];
        if (prev?.startsWith('|') && !prev.startsWith('||')) out[out.length - 1] = '||' + mdCells(prev).join('||') + '||';
        continue;
      }
      out.push('| ' + cells.map(mdInline).join(' | ') + ' |');
      continue;
    }
    if ((m = line.match(/^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/))) {
      const depth = Math.floor(m[1].replace(/\t/g, '  ').length / 2) + 1;
      const box = m[2] === undefined ? '' : (m[2] === ' ' ? '☐ ' : '☑ ');
      out.push(`${'*'.repeat(depth)} ${box}${mdInline(m[3])}`);
      continue;
    }
    if ((m = line.match(/^(\s*)\d+[.)]\s+(.*)$/))) {
      const depth = Math.floor(m[1].replace(/\t/g, '  ').length / 2) + 1;
      out.push(`${'#'.repeat(depth)} ${mdInline(m[2])}`);
      continue;
    }
    if ((m = line.match(/^>\s?(.*)$/))) { out.push(`bq. ${mdInline(m[1])}`); continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('----'); continue; }
    out.push(mdInline(line));
  }
  if (inCode) out.push('{code}');
  return out.join('\n');
}

// Режимы разрешений, которые принимает claude --permission-mode
const PERMISSION_MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan', 'default'];
/**
 * Аргументы режима разрешений агента. Пусто (или неизвестное значение) — флаг не передаём,
 * и действует defaultMode из ~/.claude/settings.json: агенту разрешено то же, что пользователю в Claude Code.
 */
function permissionArgs(mode) {
  return PERMISSION_MODES.includes(mode) ? ['--permission-mode', mode] : [];
}

/**
 * Разобрать результаты mapLimit по очереди ревью: null — задачу пропускаем (ревьюить нечего),
 * { error } — запрос в GitLab упал; такие задачи не ломают всю очередь, а уходят в failed.
 */
function splitQueueResults(queue, results) {
  const items = [];
  const failed = [];
  results.forEach((r, n) => {
    if (!r) return;
    if (r.error || !Array.isArray(r.mrs)) failed.push({ key: queue[n]?.key, error: r.error || 'нет данных' });
    else items.push(r);
  });
  return { items, failed };
}

/**
 * Кэш поиска MR по ключу задачи. Поиск (`merge_requests?search=`) у GitLab под отдельным лимитом
 * (~30 в минуту на пользователя) — без кэша очередь ревью упиралась в «requested too many times».
 * Найденное живёт fullMs, пустой ответ — emptyMs (MR может скоро появиться).
 * Если GitLab отказал, а старый ответ есть — отдаём его, а не ошибку.
 */
/** GitLab отказал из-за частоты запросов («This endpoint has been requested too many times», 429). */
function isRateLimit(msg) {
  return /requested too many times|too many requests|\b429\b|частоту запросов/i.test(String(msg || ''));
}

/**
 * Кэш поиска MR по ключу. Поиск (search=) GitLab ограничивает по частоте, поэтому: пустой ответ живёт emptyMs,
 * а после отказа «слишком много запросов» поиск blockMs не делается совсем — отдаём старый ответ или ту же ошибку,
 * не добивая лимит (21.12: очередь ревью падала по всем задачам сразу).
 */
function createKeyCache(fetch, { fullMs = 15 * 60000, emptyMs = 30 * 60000, blockMs = 2 * 60000, now = Date.now } = {}) {
  const cache = new Map();
  let blockedUntil = 0; let blockErr = null;
  return async function get(key) {
    const c = cache.get(key);
    if (c && now() - c.at < (c.list.length ? fullMs : emptyMs)) return c.list;
    if (now() < blockedUntil) { if (c) return c.list; throw blockErr; }
    try {
      const list = await fetch(key);
      cache.set(key, { at: now(), list });
      return list;
    } catch (e) {
      if (isRateLimit(e.message)) { blockedUntil = now() + blockMs; blockErr = e; }
      if (c) return c.list;
      throw e;
    }
  };
}

// ---------- Интерактивные разрешения агента ----------
// claude -p не может показать окно «Разрешить?», поэтому неразрешённый правилами инструмент он отдаёт
// MCP-инструменту из --permission-prompt-tool. Его поднимает приложение (electron/permmcp.cjs),
// запрос показывается в чате запуска, Claude ждёт ответа человека.
const PERM_SERVER = 'threadwork';
const PERM_TOOL = 'approve';
const PERM_TOOL_FULL = `mcp__${PERM_SERVER}__${PERM_TOOL}`;

/** Конфиг для --mcp-config: MCP-сервер разрешений запускается тем же exe приложения в режиме Node. */
function permissionMcpConfig({ execPath, script, url, token, runId, tag = '' }) {
  return {
    mcpServers: {
      [PERM_SERVER]: {
        type: 'stdio',
        command: execPath,
        args: [script],
        env: { ELECTRON_RUN_AS_NODE: '1', TW_PERM_URL: url, TW_PERM_TOKEN: token, TW_RUN_ID: runId, TW_TAG: tag },
      },
    },
  };
}

/**
 * Первое слово команды без пути и .exe: «C:/Git/bin/bash.exe x.sh» → «bash».
 * Присваивание PowerShell и оператор вызова пропускаются: «$d = glab api …» → «glab», «& "C:/x/git.exe" log» → «git».
 */
function stripCommand(cmd) {
  return String(cmd || '').replace(/^\s*\$[\w:]+\s*=\s*/, '').replace(/^\s*&\s+/, '').trim();
}
function commandHead(cmd) {
  const m = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(stripCommand(cmd));
  const w = m ? (m[1] || m[2] || m[3]) : '';
  return w.split(/[\\/]/).pop().replace(/\.exe$/i, '');
}

/** Команда с первым словом как у commandHead: «$d = & "C:/git.exe" log -1» → «git log -1». */
function normCommand(cmd) {
  const s = stripCommand(cmd);
  const m = /^(?:"[^"]+"|'[^']+'|\S+)/.exec(s);
  return m ? (commandHead(s) + s.slice(m[0].length)).replace(/\s+/g, ' ').trim() : '';
}

const SHELL_TOOLS = ['Bash', 'PowerShell'];
/** У интерпретатора суть команды — скрипт: «bash …/send.sh NHQ-1» → вариант «bash …/send.sh». */
const INTERPRETERS = new Set(['bash', 'sh', 'node', 'python', 'python3', 'pwsh', 'powershell']);
const shellRule = (tool, prefix) => (tool === 'Bash' ? `Bash(${prefix}:*)` : `PowerShell(${prefix} *)`);

/**
 * Варианты правила для карточки — от узкого к широкому: «PowerShell(glab api *)», «PowerShell(glab *)».
 * Два слова — если второе похоже на подкоманду (api, push, mr) или это скрипт интерпретатора (bash x.sh), а не ключ или значение.
 */
function ruleVariants(toolName, input = {}) {
  if (!SHELL_TOOLS.includes(toolName)) return [toolName];
  const w = normCommand(input.command).split(' ').filter(Boolean);
  if (!w.length) return [toolName];
  const out = [];
  if (INTERPRETERS.has(w[0].toLowerCase()) && w[1] && /^[^-"'$|;&<>]\S*\.(sh|js|cjs|mjs|py|ps1)$/i.test(w[1])) out.push(shellRule(toolName, `${w[0]} ${w[1]}`));
  else if (w[1] && /^[a-z][\w-]*$/i.test(w[1])) out.push(shellRule(toolName, `${w[0]} ${w[1]}`));
  out.push(shellRule(toolName, w[0]));
  return out;
}

/** Правило для этого инструмента и записывается как есть: «Tool» или «Tool(…)», одна строка. */
function validRule(label, toolName) {
  const s = String(label || '');
  if (!s || s.length > 200 || /[\r\n"]/.test(s) || !toolName) return false;
  if (s === toolName) return true;
  return s.startsWith(`${toolName}(`) && s.endsWith(')') && /^[^()]+$/.test(s.slice(toolName.length + 1, -1).trim());
}

/** Правило из ответа модели (строка «RULE: …»): только для того же инструмента и с префиксом команды, иначе null. */
function ruleFromAi(text, toolName) {
  const m = /^\s*RULE:\s*(.+?)\s*$/m.exec(String(text || ''));
  if (!m) return null;
  const label = m[1].replace(/^[`'"]+|[`'"]+$/g, '').trim();
  if (!validRule(label, toolName)) return null;
  const p = parseRule(label);
  if (!p || (SHELL_TOOLS.includes(toolName) && !p.head)) return null;
  return label;
}

/**
 * Правило «разрешать такое до конца запуска»: Bash и PowerShell — по первому слову команды, остальные инструменты — по имени.
 * label — как правило выглядит в настройках Claude Code (permissions.allow); у PowerShell — формат «PowerShell(git *)», как в самом Claude Code.
 */
function permissionRule(toolName, input = {}) {
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const head = commandHead(input.command);
    if (head) return { tool: toolName, head, label: toolName === 'Bash' ? `Bash(${head}:*)` : `PowerShell(${head} *)` };
  }
  return { tool: toolName, head: '', label: toolName };
}

/** Подходит ли запрос под одно из правил запуска. */
function permissionAllowed(rules, toolName, input = {}) {
  const cmd = normCommand(input.command);
  return (rules || []).some((r) => r.tool === toolName && (!r.head || cmd === r.head || cmd.startsWith(r.head + ' ')));
}

/**
 * Правила из permissions.allow, которые ThreadWork понимает сам: префикс команды («Bash(git push:*)», «PowerShell(glab api *)») и имя инструмента.
 * Шаблоны со * внутри оставляем Claude Code.
 * Нужны, когда Claude Code всё же спрашивает про составную команду («$d = glab … | ConvertFrom-Json; foreach …»).
 */
function parseRule(label) {
  const s = String(label || '');
  const m = /^(Bash|PowerShell)\(([^*()]+?)(?::\*| \*)\)$/.exec(s);
  if (m) return m[2].trim() ? { tool: m[1], head: m[2].trim().replace(/\s+/g, ' '), label: s } : null;
  return /^[\w-]+$/.test(s) ? { tool: s, head: '', label: s } : null;
}
function rulesFromAllow(list) {
  return (Array.isArray(list) ? list : []).map(parseRule).filter(Boolean);
}

/**
 * Правило «навсегда»: добавить label в permissions.allow настроек Claude Code (~/.claude/settings.json).
 * Остальные ключи и правила сохраняются. Уже есть — null (писать файл не нужно).
 */
function withAllowRule(settings, label) {
  const s = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  const perms = s.permissions && typeof s.permissions === 'object' ? s.permissions : {};
  const allow = Array.isArray(perms.allow) ? perms.allow : [];
  if (!label || allow.includes(label)) return null;
  return { ...s, permissions: { ...perms, allow: [...allow, label] } };
}

/**
 * Правка файла задачи процесса (/task-fetch, /task-next) — <worktree>/.claude/tasks/… внутри папок запуска.
 * Claude Code спрашивает о любой правке в .claude/, но файл задачи агент ведёт сам, поэтому ThreadWork разрешает его без вопроса.
 * Остальное в .claude/ (settings, hooks, commands) и .claude/tasks чужих папок по-прежнему спрашивается.
 */
const TASK_FILE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
function isTaskFileEdit(toolName, input = {}, roots = []) {
  if (!TASK_FILE_TOOLS.includes(toolName)) return false;
  const file = String((input && (input.file_path || input.notebook_path)) || '');
  if (!file || !require('path').isAbsolute(file)) return false;
  const x = require('path').resolve(file).replace(/[\\/]+/g, '/');
  const i = x.toLowerCase().lastIndexOf('/.claude/tasks/');
  if (i <= 0 || i + '/.claude/tasks/'.length >= x.length) return false;
  return isUnder(x.slice(0, i), roots);
}

/** Ответ MCP-инструменту разрешений: allow с исходными параметрами или deny с причиной для Claude. */
function permissionReply(decision, input = {}, message = '') {
  if (decision === 'allow' || decision === 'always' || decision === 'forever') return { behavior: 'allow', updatedInput: input || {} };
  const why = String(message || '').trim();
  return { behavior: 'deny', message: why ? `The user denied this action in ThreadWork: ${why}` : 'The user denied this action in ThreadWork.' };
}

/**
 * Ревью чужого MR: новые замечания — человеку на решение, а не сразу в GitLab.
 * Так после двух своих раундов на MR и всегда, если в настройках выключена автопубликация (review.askFindings).
 * Саморевью своего MR — без вопросов: его замечания разбирает агент в чате задачи.
 */
function reviewAskMode({ self = false, rounds = 0, askFindings = false } = {}) {
  return !self && (!!askFindings || rounds >= 2);
}

/** AskUserQuestion: вопросы для карточки — [{ question, header, multiSelect, options: [{ label, description }] }]. */
function askQuestions(input = {}) {
  return (Array.isArray(input?.questions) ? input.questions : []).filter((q) => q && q.question).map((q) => ({
    question: String(q.question),
    header: String(q.header || ''),
    multiSelect: !!q.multiSelect,
    options: (Array.isArray(q.options) ? q.options : []).map((o) => ({ label: String(o?.label || ''), description: String(o?.description || '') })).filter((o) => o.label),
  }));
}

/**
 * Ответы человека на AskUserQuestion → updatedInput для инструмента разрешений: answers по тексту вопроса
 * (так их ждёт Claude Code), у multiSelect — метки через «, ». Хоть один вопрос без ответа — null.
 */
function questionInput(input = {}, picks = {}) {
  const answers = {};
  for (const q of askQuestions(input)) {
    const v = picks?.[q.question];
    const s = (Array.isArray(v) ? v : [v]).map((x) => String(x ?? '').trim()).filter(Boolean).join(', ');
    if (!s) return null;
    answers[q.question] = s;
  }
  return Object.keys(answers).length ? { ...input, answers } : null;
}

/** Что показать человеку: заголовок и подробности запроса. */
function describePermission(toolName, input = {}) {
  if (toolName === 'AskUserQuestion') return { title: 'Вопрос Claude', detail: askQuestions(input).map((q) => q.question).join('\n'), description: '' };
  const mcp = mcpName(toolName);
  const detail = toolName === 'Bash' ? String(input.command || '')
    : input.file_path || input.notebook_path || input.url || input.path || input.pattern
      || (Object.keys(input || {}).length ? JSON.stringify(input, null, 2) : '');
  const title = mcp ? `${mcp.server}: ${humanize(mcp.tool)}`
    : toolName === 'Bash' ? 'Команда' : { Edit: 'Правка файла', MultiEdit: 'Правка файла', Write: 'Запись файла', Read: 'Чтение файла', WebFetch: 'Загрузка страницы', WebSearch: 'Поиск в интернете' }[toolName] || toolName;
  return { title, detail: clip(detail, 4000), description: input.description ? clip(input.description, 300) : '' };
}

/**
 * Кандидаты в ревьюеры для переключалки: люди, которые уже встречаются на доске (исполнители и ревьюеры L1/L2),
 * без повторов, по имени. issues — задачи доски ({ assignee, assigneeId, reviewers: { l1, l1Id, l2, l2Id } }).
 */
function reviewerCandidates(issues = []) {
  const byId = new Map();
  const add = (id, name) => { if (id && name && !byId.has(id)) byId.set(id, { id, name }); };
  for (const i of issues) {
    add(i.assigneeId, i.assignee);
    add(i.reviewers?.l1Id, i.reviewers?.l1);
    add(i.reviewers?.l2Id, i.reviewers?.l2);
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Тело fields для PUT задачи при смене ревьюеров. fieldIds — [поле L1, поле L2] проекта; picks — { l1, l2 }:
 * accountId, '' (снять ревьюера) или undefined (не трогать уровень).
 */
function reviewerFieldsPayload(fieldIds = [], picks = {}) {
  const body = {};
  ['l1', 'l2'].forEach((lvl, n) => {
    const f = fieldIds[n];
    const v = picks[lvl];
    if (!f || v === undefined) return;
    body[f] = v ? { accountId: String(v) } : null;
  });
  return body;
}

/** Участники Slack из users.list → [{ id, name, email }]: без ботов, удалённых и Slackbot, по имени. */
function slackPeople(members = []) {
  return members.filter((m) => m && !m.deleted && !m.is_bot && m.id !== 'USLACKBOT')
    .map((m) => ({ id: m.id, name: m.profile?.real_name || m.real_name || m.name || m.id, email: m.profile?.email || '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Кто из участников Slack — этот человек из Jira: прошлый выбор пользователя → почта → полное имя.
 * Имя засчитывается, только если совпал ровно один человек: чужому человеку сообщение предлагать нельзя.
 */
function matchSlackUser(people = [], { savedId, email, name } = {}) {
  const norm = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const saved = savedId && people.find((p) => p.id === savedId);
  if (saved) return saved.id;
  const byMail = norm(email) && people.find((p) => norm(p.email) === norm(email));
  if (byMail) return byMail.id;
  const byName = norm(name) ? people.filter((p) => norm(p.name) === norm(name)) : [];
  return byName.length === 1 ? byName[0].id : '';
}

/** Служебные символы разметки Slack в обычном тексте. */
function slackEscape(text) {
  return String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Ошибка Slack API понятным текстом. */
function slackErrorText(method, data = {}) {
  if (data.error === 'missing_scope') return `Slack: токену не хватает права ${data.needed || ''}`.trim();
  if (['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'].includes(data.error)) return 'Slack: токен не подходит или отозван — замените его в настройках';
  return `Slack ${method}: ${data.error || 'неизвестная ошибка'}`;
}

module.exports = {
  isGitlab401, gitlabDeniedText, splitSharedReviews,
  slackPeople, matchSlackUser, slackEscape, slackErrorText,
  createKeyCache, reviewerCandidates, reviewerFieldsPayload,
  TASK_STAGES, stageOfJob, withStage, taskStages, isRateLimit,
  PERMISSION_MODES, permissionArgs, splitQueueResults,
  frontmatter, PERM_TOOL_FULL, permissionMcpConfig, commandHead, permissionRule, permissionAllowed, withAllowRule, rulesFromAllow, parseRule, normCommand, ruleVariants, validRule, ruleFromAi, isTaskFileEdit, permissionReply, describePermission, askQuestions, questionInput, reviewAskMode,
  safeFileName, withAttachments,
  effortFor, lastEffort, modelCatalog,
  CLAUDE_ACTIVITIES, isTestCommand, createActivityClock, localDate, localTime, matchClaudeAttribute, activityChoices, activityValue, findMergeableWorklog, mergedWorklogBody, isTempoTransient, tempoErrorText, datesBetween, buildTimesheet,
  extractKeys, mapMrsToIssues, needsMrSearch, shortRef, projectPath, authorThreads, myReview, mergeBlockers, reviewLevel, mrReviewStatus,
  statusHints, timeProgress, fmtDuration, parseDuration, parseStreamLine, stripServiceNotices, splitToolList, updateContext, sessionMeta, sessionStats, updateAgents, wallClockTime, sessionIssueKey, sessionToLog, isUnder, defaultWorktreesDir, isAuthError, missingToolMessage, parseRegValue, mergePath, mrLinksOf, resolveWikiDir, devWorktreePath, reviewWorktreePath, describeTool, toolEntry, toolResultEntry, mcpName, branchName,
  commentLines, reopenInfo, suggestDevLine,
  projectForIssue, lineForTarget, suggestPlanLine, quoteCmdArg, normalizeRepoUrl, submoduleProjects, pushOrder, mergedMrFor, freeTaskBranch, parseGitStatus,
  zonedParts, zonedToUtc, dailyWindow, utc, parseQuestions, myOpenThreads, severityCounts, approvalBlockers, parseUsage, NEUTRAL_NOTE, parsePlan, parseFindings,
  pickInProgress, transitionFormFields, transitionFieldsPayload, transitionMissing, devBusy, planWaits, replyDoneAt, isColleagueReview, runJobLabel, mergeTaskRuns, NO_DEPLOY, parseComponents, planComponents,
  TASK_PLAN_START, TASK_PLAN_END, extractTaskPlan, lastTaskPlan, markdownToJiraWiki, TASK_PLAN_SIGNATURE, findJiraPlan, pickTaskPlan,
};

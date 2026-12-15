// Сборка данных для экранов: доска, ревью, лента.
const store = require('./store.cjs');
const jira = require('./jira.cjs');
const gitlab = require('./gitlab.cjs');
const L = require('./logic.cjs');

let lastBoard = null;
let lastBoardMrs = [];

function personName(u) { return u?.displayName || u?.name || ''; }

/** Представление MR для UI с моим статусом (автор или ревьюер). */
function mrView(mr, details, ctx) {
  const v = {
    id: mr.id, iid: mr.iid, projectId: mr.project_id, ref: L.shortRef(mr), projectPath: L.projectPath(mr),
    url: mr.web_url, title: mr.title, state: mr.state, draft: !!mr.draft,
    source_branch: mr.source_branch, target_branch: mr.target_branch,
    authorUsername: mr.author?.username, authorName: mr.author?.name, updatedAt: mr.updated_at,
    blockers: mr.state === 'opened' ? L.mergeBlockers(mr) : [],
    mine: mr.author?.username === ctx.me,
  };
  if (mr.state !== 'opened' || !details || details.error) {
    if (details?.error) v.error = details.error;
    return v;
  }
  v.approvedBy = details.approvals.map((a) => a.name);
  v.mrReview = L.mrReviewStatus(details.discussions, details.lastCommitAt);
  // апрув нужен на любой MR, даже если правила GitLab проекта его не требуют (approvals_left = 0)
  v.approvedOk = details.approvals.length > 0 && (details.approvalsLeft === 0 || details.approvalsLeft === null);
  if (v.mine) {
    const a = L.authorThreads({ discussions: details.discussions, approvedBy: details.approvals.map((x) => x.username), lastCommitAt: details.lastCommitAt, me: ctx.me, bots: ctx.bots });
    v.author = {
      state: a.state, reviewers: a.reviewers, total: a.total,
      todo: a.todo, waiting: a.waiting, general: a.general, botOpen: a.botOpen, selfFindings: a.selfFindings, selfAnswered: a.selfAnswered,
      commitAfterLastNote: a.commitAfterLastNote,
    };
  } else {
    const r = L.myReview({ discussions: details.discussions, approvals: details.approvals, lastCommitAt: details.lastCommitAt, me: ctx.me });
    v.review = { state: r.state, states: r.states, approved: r.approved, myLast: r.myLast, replied: r.replied, waiting: r.waiting, needsAction: r.needsAction };
    // MR нацелен на ветку другой задачи — цепочка
    const depKeys = L.extractKeys(mr.target_branch).filter((k) => !L.extractKeys(mr.source_branch, mr.title).includes(k));
    if (depKeys.length) v.dependsOn = depKeys;
  }
  return v;
}

async function context() {
  const s = store.getSettings();
  const [gMe, jMe] = await Promise.all([gitlab.me(), jira.myself()]);
  return { me: gMe.username, jiraMe: jMe.accountId, bots: s.gitlab.bots || [], s };
}

function reviewersOf(issue, s) {
  const project = issue.key.split('-')[0];
  const [f1, f2] = s.jira.reviewerFields?.[project] || [];
  const u1 = f1 ? issue.fields[f1] : null;
  const u2 = f2 ? issue.fields[f2] : null;
  return { l1: personName(u1), l2: personName(u2), l1Id: u1?.accountId, l2Id: u2?.accountId };
}

const keyMrCache = new Map();
/** MR задачи по ключу: кэш 15 мин (пусто — 5 мин, вдруг MR скоро появится). */
async function mrsForKeyCached(key) {
  const c = keyMrCache.get(key);
  if (c && Date.now() - c.at < (c.list.length ? 15 : 5) * 60000) return c.list;
  const list = await gitlab.mrsForKey(key);
  keyMrCache.set(key, { at: Date.now(), list });
  return list;
}

async function loadBoard(agentSecondsByKey = {}) {
  const ctx = await context();
  const { s } = ctx;
  if (!s.jira.boardId) throw new Error('Выберите доску в настройках');
  const jb = await jira.loadBoard(s.jira.boardId, { onlyMine: s.jira.onlyMine });
  const since = jb.sprint?.startDate || new Date(Date.now() - 14 * 864e5).toISOString();
  const mrs = await gitlab.boardMrs(since);
  lastBoardMrs = mrs;
  const byKey = L.mapMrsToIssues(mrs);
  const keys = new Set(jb.issues.map((i) => i.key));
  // MR, влитые до начала спринта (NHQ-7001: hq!958 влит 11.12, спринт начался позже), в общий запрос не попадают —
  // для задач без MR ищем их по ключу (с кэшем, чтобы не спрашивать GitLab каждый опрос)
  const missing = [...keys].filter((k) => !byKey[k]);
  const found = await gitlab.mapLimit(missing, 4, (k) => mrsForKeyCached(k).catch(() => []));
  missing.forEach((k, n) => { if (found[n].length) byKey[k] = found[n]; });
  // Только MR задач текущего спринта
  const relevant = [...new Set(Object.entries(byKey).filter(([k]) => keys.has(k)).flatMap(([, list]) => list))];
  const openRel = relevant.filter((m) => m.state === 'opened');
  const details = await gitlab.mapLimit(openRel, 6, gitlab.mrDetails);
  const detailById = new Map(openRel.map((m, i) => [m.id, details[i]]));

  const issues = jb.issues.map((it) => {
    const f = it.fields;
    const assignedToMe = f.assignee?.accountId === ctx.jiraMe;
    const mrList = (byKey[it.key] || []).map((m) => mrView(m, detailById.get(m.id), ctx))
      .sort((a, b) => (a.state === b.state ? a.ref.localeCompare(b.ref) : a.state === 'opened' ? -1 : 1));
    const rv = reviewersOf(it, s);
    const level = L.reviewLevel(f.status?.name);
    return {
      key: it.key, summary: f.summary, url: `${s.jira.baseUrl}/browse/${it.key}`,
      status: f.status?.name, statusId: f.status?.id, statusCategory: f.status?.statusCategory?.key,
      type: f.issuetype?.name, priority: f.priority?.name,
      assignee: personName(f.assignee), assignedToMe,
      reviewers: { ...rv, meL1: rv.l1Id === ctx.jiraMe, meL2: rv.l2Id === ctx.jiraMe },
      level,
      time: L.timeProgress(f.timetracking, agentSecondsByKey[it.key] || 0),
      mrs: mrList,
      hints: L.statusHints({ status: f.status?.name, statusCategory: f.status?.statusCategory?.key, assignedToMe }, mrList, ctx.me),
    };
  });

  const mine = issues.filter((i) => i.assignedToMe);
  const summary = {
    readyConflict: issues.filter((i) => i.hints.some((h) => h.code === 'ready_but_conflict')).length,
    humanTodo: mine.reduce((n, i) => n + i.mrs.reduce((m, mr) => m + (mr.author ? mr.author.todo.length + mr.author.general.length : 0), 0), 0),
    mismatch: mine.filter((i) => i.hints.some((h) => h.code !== 'ready_but_conflict')).length,
    overEstimate: mine.filter((i) => i.time.over && i.statusCategory !== 'done').length,
    conflicts: issues.flatMap((i) => i.mrs).filter((m) => m.mine && m.blockers.some((b) => b.code === 'conflict')).length,
  };
  lastBoard = { board: jb.board, sprint: jb.sprint, columns: jb.columns, issues, summary, me: { gitlab: ctx.me }, loadedAt: Date.now() };
  return lastBoard;
}

/** Очередь ревью: задачи, где я ревьюер текущего уровня (по полям Jira), и их MR. */
async function loadReviews() {
  const ctx = await context();
  const { s } = ctx;
  const queue = await jira.myReviewQueue();
  const boardByKey = L.mapMrsToIssues(lastBoardMrs);
  const items = await gitlab.mapLimit(queue, 4, async (it) => {
    let all = boardByKey[it.key] || [];
    let list = all.filter((m) => m.state === 'opened');
    if (!list.length) { all = await gitlab.mrsForKey(it.key); list = all.filter((m) => m.state === 'opened'); }
    // открытых MR нет, а смерженные есть — ревьюить нечего, хотя в Jira задача ещё в Code Review
    if (!list.length && all.some((m) => m.state === 'merged')) return null;
    const det = await gitlab.mapLimit(list, 4, gitlab.mrDetails);
    const f = it.fields;
    return {
      key: it.key, summary: f.summary, url: `${s.jira.baseUrl}/browse/${it.key}`, status: f.status?.name,
      level: L.reviewLevel(f.status?.name), assignee: personName(f.assignee),
      mrs: list.map((m, i) => mrView(m, det[i], ctx)),
    };
  });
  items.splice(0, items.length, ...items.filter(Boolean));
  const keys = new Set(queue.map((q) => q.key));
  const reviewerMrs = await gitlab.reviewerMrs().catch(() => []);
  const extra = (reviewerMrs || []).filter((m) => !L.extractKeys(m.title, m.source_branch).some((k) => keys.has(k)))
    .map((m) => ({ ref: L.shortRef(m), url: m.web_url, title: m.title, authorName: m.author?.name }));

  const order = { not_reviewed: 0, author_replied: 1, new_commits: 2, resolved_not_approved: 3, waiting_author: 4, approved: 5 };
  const rank = (it) => Math.min(9, ...it.mrs.map((m) => order[m.review?.state] ?? 9));
  items.sort((a, b) => rank(a) - rank(b));

  // Новые MR на ревью — для уведомлений
  const seen = new Set(store.getState('seenReviews', []));
  const fresh = items.flatMap((i) => i.mrs.filter((m) => !seen.has(m.id)).map((m) => ({ ...m, key: i.key, summary: i.summary })));
  store.setState('seenReviews', [...new Set([...seen, ...items.flatMap((i) => i.mrs.map((m) => m.id))])].slice(-2000));
  return { items, extra, fresh, loadedAt: Date.now() };
}

/** Лента: todo из GitLab. */
async function loadFeed() {
  const s = store.getSettings();
  const dismissed = new Set(store.getState('feedDismissed', []));
  const errors = [];
  const todos = await gitlab.todos().catch((e) => { errors.push(e.message); return []; });
  const actions = {
    review_requested: 'запросил(а) ревью', mentioned: 'упомянул(а) тебя', directly_addressed: 'обратился(ась) к тебе',
    unmergeable: 'MR стал unmergeable', review_submitted: 'оставил(а) ревью', approval_required: 'нужен твой апрув',
    build_failed: 'упал пайплайн', assigned: 'назначил(а) тебя', marked: 'добавил(а) todo',
  };
  const items = [
    ...(todos || []).map((t) => ({
      id: `gl:${t.id}`, todoId: t.id, source: 'gitlab', ts: Date.parse(t.created_at),
      author: t.author?.name, action: t.action_name,
      title: `${t.author?.name || ''} ${actions[t.action_name] || t.action_name} · ${t.target?.references?.full ? L.shortRef(t.target) : ''}`.trim(),
      text: String(t.body || '').slice(0, 400), url: t.target_url,
      keys: L.extractKeys(t.target?.title, t.target?.source_branch, t.body),
      isBot: (s.gitlab.bots || []).includes(t.author?.username),
    })),
  ].filter((x) => !dismissed.has(x.id)).sort((a, b) => b.ts - a.ts);
  const seen = new Set(store.getState('feedSeen', []));
  const fresh = items.filter((x) => !seen.has(x.id) && !x.isBot);
  store.setState('feedSeen', [...new Set([...seen, ...items.map((x) => x.id)])].slice(-3000));
  return { items, fresh, errors, loadedAt: Date.now() };
}

async function dismissFeed(item) {
  if (item.source === 'gitlab' && item.todoId) await gitlab.markTodoDone(item.todoId);
  const d = store.getState('feedDismissed', []);
  d.push(item.id);
  store.setState('feedDismissed', d.slice(-3000));
}

function getLastBoard() { return lastBoard; }

module.exports = { loadBoard, loadReviews, loadFeed, dismissFeed, getLastBoard, mrView };

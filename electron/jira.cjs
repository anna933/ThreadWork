const store = require('./store.cjs');

function cfg() {
  const s = store.getSettings().jira;
  const token = store.getSecret('jiraToken');
  if (!s.baseUrl || !s.email || !token) throw new Error('Jira не настроена: укажите email и API-токен в настройках');
  return { base: s.baseUrl.replace(/\/+$/, ''), auth: 'Basic ' + Buffer.from(`${s.email}:${token}`).toString('base64'), s };
}

async function request(pathAndQuery, { method = 'GET', body } = {}) {
  const { base, auth } = cfg();
  const res = await fetch(base + pathAndQuery, {
    method,
    headers: { Authorization: auth, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Jira ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.status === 204 ? null : res.json();
}

let me = null;
async function myself() {
  if (!me) me = await request('/rest/api/2/myself');
  return me;
}
function reset() { me = null; }

function reviewerFieldIds() {
  const rf = store.getSettings().jira.reviewerFields || {};
  return [...new Set(Object.values(rf).flat())];
}

function issueFields() {
  return ['summary', 'status', 'assignee', 'issuetype', 'priority', 'timetracking', 'parent', 'updated', 'labels', ...reviewerFieldIds()].join(',');
}

async function listBoards() {
  const all = [];
  for (let startAt = 0; startAt < 1000; startAt += 50) {
    const page = await request(`/rest/agile/1.0/board?${new URLSearchParams({ startAt, maxResults: 50 })}`);
    all.push(...page.values.map((b) => ({ id: b.id, name: b.name, type: b.type, project: b.location?.projectKey || '' })));
    if (page.isLast || !page.values.length) break;
  }
  return all;
}

async function searchAll(pathBase, jql, max = 1000) {
  const issues = [];
  for (let startAt = 0; startAt < max; startAt += 100) {
    const q = new URLSearchParams({ jql, fields: issueFields(), startAt, maxResults: 100 });
    const page = await request(`${pathBase}?${q}`);
    issues.push(...page.issues);
    if (startAt + page.issues.length >= page.total || !page.issues.length) break;
  }
  return issues;
}

/** Доска: колонки + задачи активного спринта (scrum) или текущие (kanban). */
async function loadBoard(boardId, { onlyMine } = {}) {
  const [board, conf] = await Promise.all([
    request(`/rest/agile/1.0/board/${boardId}`),
    request(`/rest/agile/1.0/board/${boardId}/configuration`),
  ]);
  let sprint = null;
  const clauses = [];
  if (board.type === 'scrum') {
    const sp = await request(`/rest/agile/1.0/board/${boardId}/sprint?state=active`);
    sprint = sp.values?.[0] || null;
    clauses.push(sprint ? `sprint = ${sprint.id}` : 'sprint in openSprints()');
  } else {
    clauses.push('(statusCategory != Done OR updated >= -14d)');
  }
  if (onlyMine) clauses.push('assignee = currentUser()');
  const issues = await searchAll(`/rest/agile/1.0/board/${boardId}/issue`, clauses.join(' AND '));
  const columns = conf.columnConfig.columns
    .map((c) => ({ name: c.name, statusIds: c.statuses.map((s) => s.id) }))
    .filter((c) => c.statusIds.length);
  return {
    board: { id: board.id, name: board.name, type: board.type },
    sprint: sprint && { id: sprint.id, name: sprint.name, startDate: sprint.startDate, endDate: sprint.endDate },
    columns,
    issues,
  };
}

/** Задачи, где я ревьюер текущего уровня (правило из code-review-board). */
async function myReviewQueue() {
  const rf = store.getSettings().jira.reviewerFields || {};
  const l1 = Object.values(rf).map((x) => x[0]).filter(Boolean);
  const l2 = Object.values(rf).map((x) => x[1]).filter(Boolean);
  if (!l1.length) return [];
  const cf = (id) => `cf[${id.replace('customfield_', '')}] = currentUser()`;
  const jql = `((status in ("Code Review Level 1", "Pending review Level 1") AND (${l1.map(cf).join(' OR ')})) OR `
    + `(status in ("Code Review Level 2", "Pending Review Level 2") AND (${l2.map(cf).join(' OR ')}))) `
    + 'AND (assignee != currentUser() OR assignee is EMPTY) ORDER BY key DESC';
  return searchJql(jql, 200);
}

/** Поиск по JQL через новый API (/rest/api/3/search/jql, страницы по nextPageToken). */
async function searchJql(jql, max = 500) {
  const issues = [];
  let nextPageToken;
  do {
    const q = new URLSearchParams({ jql, fields: issueFields(), maxResults: 100 });
    if (nextPageToken) q.set('nextPageToken', nextPageToken);
    const page = await request(`/rest/api/3/search/jql?${q}`);
    issues.push(...(page.issues || []));
    nextPageToken = page.isLast ? null : page.nextPageToken;
  } while (nextPageToken && issues.length < max);
  return issues;
}

/** Полная информация по задаче для промпта (описание в wiki-разметке через API v2). */
async function getIssue(key) {
  const q = new URLSearchParams({ fields: 'summary,description,issuetype,priority,status,subtasks,parent,labels,components,fixVersions,comment,issuelinks,timetracking,updated' });
  const issue = await request(`/rest/api/2/issue/${encodeURIComponent(key)}?${q}`);
  // Jira вложила не все комментарии — догружаем: агент должен видеть их целиком
  const c = issue.fields?.comment;
  if (c && c.total > (c.comments || []).length) {
    const all = [];
    for (;;) {
      const page = await request(`/rest/api/2/issue/${encodeURIComponent(key)}/comment?startAt=${all.length}&maxResults=100&orderBy=created`);
      all.push(...(page.comments || []));
      if (!page.comments?.length || all.length >= page.total) break;
    }
    c.comments = all;
  }
  return issue;
}

/**
 * Переходы задачи с полями их экранов (как форма перехода в самой Jira). У каждого fields — поля, которые
 * приложение умеет показать, с текущими значениями задачи (transitionFormFields).
 */
async function transitions(key) {
  const L = require('./logic.cjs');
  const r = await request(`/rest/api/2/issue/${encodeURIComponent(key)}/transitions?expand=transitions.fields`);
  const keys = [...new Set(r.transitions.flatMap((t) => Object.keys(t.fields || {})))];
  let current = {};
  if (keys.length) {
    try { current = (await request(`/rest/api/2/issue/${encodeURIComponent(key)}?${new URLSearchParams({ fields: keys.join(',') })}`)).fields || {}; } catch { /* без текущих значений */ }
  }
  return r.transitions.map((t) => {
    const toCategory = t.to?.statusCategory?.key;
    return { id: t.id, name: t.name, to: t.to?.name, toCategory, fields: L.transitionFormFields(t.fields, current) };
  });
}
const doTransition = (key, id, fields) => request(`/rest/api/2/issue/${encodeURIComponent(key)}/transitions`, {
  method: 'POST', body: { transition: { id }, ...(fields && Object.keys(fields).length ? { fields } : {}) },
});

/**
 * Перевести задачу в «В работе» (у NHQ переход называется «Ход запуска»). Ищем по целевому статусу,
 * а не по имени перехода. → { moved, to } ; moved=false, если подходящего перехода нет.
 */
async function moveToInProgress(key) {
  const t = require('./logic.cjs').pickInProgress(await transitions(key));
  if (!t) return { moved: false };
  await doTransition(key, t.id);
  return { moved: true, to: t.to };
}

/** Ворклог. seconds > 0, comment — текст. */
function addWorklog(key, seconds, comment, started) {
  const body = { timeSpentSeconds: Math.round(seconds), comment: comment || undefined };
  if (started) body.started = started;
  return request(`/rest/api/2/issue/${encodeURIComponent(key)}/worklog`, { method: 'POST', body });
}

/** История изменений задачи, от старых к новым (все страницы: переоткрытие — в конце). */
async function changelog(key) {
  const all = [];
  for (;;) {
    const r = await request(`/rest/api/2/issue/${encodeURIComponent(key)}/changelog?maxResults=100&startAt=${all.length}`);
    all.push(...(r.values || []));
    if (r.isLast !== false || !r.values?.length) return all;
  }
}

/** Ворклоги задачи начиная с момента startedAfterMs (комментарии — текстом, API v2). */
async function worklogs(key, startedAfterMs) {
  const r = await request(`/rest/api/2/issue/${encodeURIComponent(key)}/worklog?startedAfter=${Math.floor(startedAfterMs)}&maxResults=100`);
  return r.worklogs || [];
}

/** Компоненты проекта [{ name, description }], кэш на час. */
const componentCache = new Map();
async function projectComponents(projectKey) {
  const c = componentCache.get(projectKey);
  if (c && Date.now() - c.at < 3600000) return c.list;
  const r = await request(`/rest/api/2/project/${encodeURIComponent(projectKey)}/components`);
  const list = (r || []).map((x) => ({ name: x.name, description: x.description || '' }));
  componentCache.set(projectKey, { at: Date.now(), list });
  return list;
}

/** Добавить/снять компоненты задачи по именам (остальные компоненты не трогаются). */
function updateComponents(key, add = [], remove = []) {
  const ops = [...add.map((name) => ({ add: { name } })), ...remove.map((name) => ({ remove: { name } }))];
  if (!ops.length) return Promise.resolve(null);
  return request(`/rest/api/2/issue/${encodeURIComponent(key)}`, { method: 'PUT', body: { update: { components: ops } } });
}

/** Комментарий к задаче (разметка Jira wiki, API v2). Так публикует план приложение. */
function addComment(key, body) {
  return request(`/rest/api/2/issue/${encodeURIComponent(key)}/comment`, { method: 'POST', body: { body } });
}

/** Заменить текст комментария (свой комментарий ThreadWork с планом). */
function updateComment(key, id, body) {
  return request(`/rest/api/2/issue/${encodeURIComponent(key)}/comment/${encodeURIComponent(id)}`, { method: 'PUT', body: { body } });
}

/** Сменить ревьюеров L1/L2 (поля проекта из настроек). picks: { l1, l2 } — accountId, '' — снять, undefined — не трогать. */
function setReviewers(key, picks) {
  const L = require('./logic.cjs');
  const project = key.split('-')[0];
  const fieldIds = store.getSettings().jira.reviewerFields?.[project];
  if (!fieldIds?.length) throw new Error(`Для проекта ${project} не заданы поля ревьюеров`);
  const fields = L.reviewerFieldsPayload(fieldIds, picks);
  if (!Object.keys(fields).length) return Promise.resolve(null);
  return request(`/rest/api/2/issue/${encodeURIComponent(key)}`, { method: 'PUT', body: { fields } });
}

/** Поиск людей Jira по имени/почте → [{ id, name }] (только активные пользователи, без ботов и приложений). */
async function searchUsers(query) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  const r = await request(`/rest/api/3/user/search?${new URLSearchParams({ query: q, maxResults: 20 })}`);
  return (r || []).filter((u) => u.active !== false && (!u.accountType || u.accountType === 'atlassian'))
    .map((u) => ({ id: u.accountId, name: u.displayName }));
}

/** Почта человека по accountId; '' — если он скрыл её в профиле Atlassian. */
async function userEmail(accountId) {
  const u = await request(`/rest/api/3/user?${new URLSearchParams({ accountId })}`);
  return u?.emailAddress || '';
}

module.exports = { userEmail, setReviewers, searchUsers, addComment, updateComment, projectComponents, updateComponents, myself, reset, listBoards, loadBoard, myReviewQueue, getIssue, transitions, doTransition, moveToInProgress, addWorklog, searchJql, changelog, worklogs };

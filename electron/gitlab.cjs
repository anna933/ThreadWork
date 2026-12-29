const { execFile } = require('child_process');
const store = require('./store.cjs');
const { missingToolMessage, isGitlab401, gitlabDeniedText } = require('./logic.cjs');
const { refreshPath } = require('./envpath.cjs');

/** Вызов GitLab API через уже авторизованный glab. */
function api(endpoint, { method } = {}) {
  const { host } = store.getSettings().gitlab;
  const args = ['api', ...(host ? ['--hostname', host] : []), ...(method ? ['-X', method] : []), endpoint];
  return new Promise((resolve, reject) => {
    const call = (retried) => execFile('glab', args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 60000 }, (err, stdout, stderr) => {
      if (err) {
        // glab поставили после запуска приложения — перечитать PATH из Windows и повторить один раз
        if (err.code === 'ENOENT' && !retried && refreshPath()) return call(true);
        const missing = missingToolMessage('glab', err);
        if (missing) return reject(new Error(missing));
        const msg = (stderr || err.message).trim();
        if (/no such host|dial tcp/i.test(msg)) return reject(new Error(`GitLab ${host} недоступен — включён ли VPN?`));
        if (/requested too many times|too many requests|\b429\b/i.test(msg)) return reject(new Error('GitLab ограничил частоту запросов — повторю через пару минут'));
        if (isGitlab401(msg)) {
          if (endpoint === 'user') return reject(new Error(`glab не авторизован на ${host}: glab auth login --hostname ${host}`));
          // 401 бывает и при рабочем входе (повторный апрув, нет прав) — проверяем вход, прежде чем звать человека входить заново
          return api('user').then(() => reject(new Error(gitlabDeniedText(msg))), reject);
        }
        return reject(new Error(`glab: ${msg.slice(0, 400)}`));
      }
      if (!stdout.trim()) return resolve(null);
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('glab вернул не JSON: ' + stdout.slice(0, 200))); }
    });
    call(false);
  });
}

let cachedUser = null;
async function me() {
  if (!cachedUser) cachedUser = await api('user');
  return cachedUser;
}
function reset() { cachedUser = null; detailCache.clear(); approvalsCache.clear(); }

const enc = encodeURIComponent;
function scopeBase() {
  const { group } = store.getSettings().gitlab;
  return group ? `groups/${enc(group)}/merge_requests` : 'merge_requests';
}

async function pages(base, query, maxPages = 5) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const list = await api(`${base}?${query}&per_page=100&page=${page}`);
    out.push(...(list || []));
    if (!list || list.length < 100) break;
  }
  return out;
}

/** Открытые MR группы + слитые недавно (для «merged» на карточках). */
async function boardMrs(mergedSince) {
  const [opened, merged] = await Promise.all([
    pages(scopeBase(), 'state=opened&scope=all&order_by=updated_at'),
    pages(scopeBase(), `state=merged&scope=all&order_by=updated_at&updated_after=${enc(mergedSince)}`, 3),
  ]);
  return [...opened, ...merged];
}

/** Открытые MR группы — для очереди ревью, если доска ещё не загружалась. */
async function openedMrs() {
  return pages(scopeBase(), 'state=opened&scope=all&order_by=updated_at');
}

async function reviewerMrs() {
  const u = await me();
  return api(`merge_requests?state=opened&scope=all&reviewer_username=${enc(u.username)}&per_page=100`);
}

/** Поиск MR по ключу задачи (для задач вне доски, например из очереди ревью). */
async function mrsForKey(key) {
  const re = new RegExp(key + '(?!\\d)', 'i');
  const list = await api(`merge_requests?scope=all&search=${enc(key)}&per_page=100`);
  return (list || []).filter((m) => m.state !== 'closed' && re.test(`${m.source_branch} ${m.title}`));
}

// Обсуждения и последний коммит кэшируются по id + updated_at + числу заметок + последнему коммиту:
// GitLab двигает updated_at не на каждую заметку (в hq!979 заметка 12:09:54, а updated_at 12:09:12),
// поэтому одного updated_at мало — после ревью статус мог застревать на старом.
// Апрувы в этот ключ не попадают: снятие и постановка апрува не меняют ни updated_at, ни user_notes_count
// (у hq!787 слетел апрув, а карточка так и показывала «approved»). Поэтому /approvals спрашиваем на каждом опросе,
// кэш — только APPROVALS_TTL, чтобы доска и «Ревью» в одном тике не дёргали один MR дважды.
const APPROVALS_TTL = 60000;
const detailCache = new Map();
const approvalsCache = new Map();
async function mrApprovals(mr, base) {
  const c = approvalsCache.get(mr.id);
  if (c && Date.now() - c.at < APPROVALS_TTL) return c.value;
  const approvals = await api(`${base}/approvals`);
  const value = {
    approvals: (approvals?.approved_by || []).map((a) => ({ username: a.user.username, name: a.user.name, approvedAt: a.approved_at || null })),
    approvalsLeft: approvals?.approvals_left ?? null,
  };
  approvalsCache.set(mr.id, { at: Date.now(), value });
  return value;
}
async function mrDetails(mr) {
  const base = `projects/${mr.project_id}/merge_requests/${mr.iid}`;
  const ck = `${mr.id}:${mr.updated_at}:${mr.user_notes_count ?? ''}:${mr.sha || ''}`;
  let rest = detailCache.get(ck);
  const [appr] = await Promise.all([
    mrApprovals(mr, base),
    rest ? null : (async () => {
      const [discussions, commits] = await Promise.all([
        api(`${base}/discussions?per_page=100`),
        api(`${base}/commits?per_page=1`),
      ]);
      rest = {
        discussions: discussions || [],
        // время коммита приходит с поясом автора (+04:00) — приводим к UTC, как у заметок и апрувов
        lastCommitAt: commits?.[0]?.created_at ? new Date(commits[0].created_at).toISOString() : null,
      };
      for (const k of detailCache.keys()) if (k.startsWith(`${mr.id}:`)) detailCache.delete(k);
      detailCache.set(ck, rest);
    })(),
  ]);
  return { ...rest, ...appr };
}

/** Выполнить fn над элементами с ограничением параллельности. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]).catch((e) => ({ error: e.message }));
    }
  }));
  return out;
}


/** Мои события (пуши, комментарии, апрувы) после даты YYYY-MM-DD (не включая её). */
async function events(afterDate) {
  return pages('events', `after=${afterDate}&sort=desc`, 5);
}

const mrCache = new Map();
/** MR по проекту и iid (кэш на сессию). */
async function mr(projectId, iid) {
  const k = `${projectId}!${iid}`;
  if (!mrCache.has(k)) mrCache.set(k, api(`projects/${projectId}/merge_requests/${iid}`).catch(() => null));
  return mrCache.get(k);
}

/** Мои MR, созданные или слитые после момента sinceIso. */
async function myMrsSince(sinceIso) {
  const [created, merged] = await Promise.all([
    api(`merge_requests?scope=created_by_me&created_after=${enc(sinceIso)}&per_page=100`),
    api(`merge_requests?scope=created_by_me&state=merged&updated_after=${enc(sinceIso)}&per_page=100`),
  ]);
  return { created: created || [], merged: merged || [] };
}

module.exports = { api, me, reset, boardMrs, openedMrs, reviewerMrs, mrsForKey, mrDetails, mapLimit, events, mr, myMrsSince };

// Tempo Timesheets REST API v4: списание времени с атрибутом вида работы («Claude AI Development» и т. п.).
// Токен — Tempo → Settings → API integration; хранится зашифрованным (safeStorage), как токен Jira.
const store = require('./store.cjs');
const { matchClaudeAttribute, activityChoices, activityValue, findMergeableWorklog, mergedWorklogBody, isTempoTransient, tempoErrorText } = require('./logic.cjs');

function cfg() {
  const token = store.getSecret('tempoToken');
  if (!token) throw new Error('Tempo не настроен: добавьте API-токен Tempo в настройках');
  const base = (store.getSettings().tempo?.baseUrl || 'https://api.tempo.io/4').replace(/\/+$/, '');
  return { base, token };
}

const RETRY_MS = [1000, 3000]; // паузы перед повторами при временном сбое Tempo
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ошибка запроса; transient — сбой шлюза или сети: для записи неизвестно, сохранилась ли она. */
function requestError(status, text) {
  return Object.assign(new Error(tempoErrorText(status, text)), { status, transient: isTempoTransient(status) });
}

async function requestOnce(path, { method = 'GET', body } = {}) {
  const { base, token } = cfg();
  let res;
  try {
    res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) { throw requestError(0, e.cause?.code || e.message); }
  if (!res.ok) throw requestError(res.status, await res.text().catch(() => ''));
  return res.status === 204 ? null : res.json();
}

/** GET и PUT при временном сбое повторяются (PUT несёт итоговое время, повтор его не удвоит); POST — никогда: возможен дубль. */
async function request(path, opts = {}) {
  for (let i = 0; ; i++) {
    try { return await requestOnce(path, opts); } catch (e) {
      if (!e.transient || opts.method === 'POST' || i >= RETRY_MS.length) throw e;
      await sleep(RETRY_MS[i]);
    }
  }
}

/**
 * Записать ворклог. При временном сбое ответа нет, а запись могла сохраниться: find() ищет её в Tempo.
 * Нашлась — списание удалось; нет — ошибка говорит, можно ли списывать ещё раз.
 */
async function writeWorklog(path, opts, find) {
  try { return await request(path, opts); } catch (e) {
    if (!e.transient) throw e;
    const unknown = `${e.message}. Неизвестно, сохранилась ли запись: проверь в Tempo, прежде чем списывать ещё раз`;
    if (!find) throw new Error(unknown);
    await sleep(RETRY_MS[0]);
    let saved;
    try { saved = await find(); } catch { throw new Error(unknown); }
    if (saved) return saved;
    throw new Error(`${e.message}. В Tempo этой записи не видно — время не списано, попробуй ещё раз через пару минут`);
  }
}

let attrCache = null;
function reset() { attrCache = null; }

/** Атрибут Tempo со значениями «Claude AI …» и соответствие вид работы → значение. */
async function claudeAttribute() {
  if (attrCache) return attrCache;
  const r = await request('/work-attributes?limit=200');
  const m = matchClaudeAttribute(r.results || r);
  if (!m) throw new Error('В Tempo не найден атрибут со значениями «Claude AI Research / Code review / Development / Testing»');
  attrCache = m;
  return m;
}

async function check() {
  reset();
  const m = await claudeAttribute();
  const other = m.options.length - (4 - m.missing.length);
  return `атрибут «${m.name || m.key}»: найдено ${4 - m.missing.length} из 4${m.missing.length ? ` (нет: ${m.missing.join(', ')})` : ''}${other > 0 ? `, других видов работы: ${other}` : ''}`;
}

/** Виды работы для ручного списания: «Claude AI …» и остальные значения атрибута Tempo. */
async function activities() {
  return activityChoices(await claudeAttribute());
}

/** Норма дня по графику Tempo (секунды) и тип дня; null — графика нет. */
async function daySchedule(accountId, date) {
  const q = new URLSearchParams({ from: date, to: date });
  const r = await request(`/user-schedule/${encodeURIComponent(accountId)}?${q}`);
  const list = r?.results || [];
  const d = list.find((x) => x.date === date) || list[0];
  return d ? { seconds: Number(d.requiredSeconds) || 0, type: d.type || '' } : null;
}

/** Мои записи Tempo за день (любые, не только Claude): [{ issueId, seconds }]. */
async function myWorklogs(accountId, date) {
  const q = new URLSearchParams({ from: date, to: date, limit: '1000' });
  const r = await request(`/worklogs/user/${encodeURIComponent(accountId)}?${q}`);
  return (r?.results || []).map((w) => ({ issueId: String(w.issue?.id || ''), seconds: Number(w.timeSpentSeconds) || 0 })).filter((w) => w.issueId);
}

/** График Tempo за период: [{ date, requiredSeconds, type }]. */
async function scheduleRange(accountId, from, to) {
  const q = new URLSearchParams({ from, to });
  const r = await request(`/user-schedule/${encodeURIComponent(accountId)}?${q}`);
  return r?.results || [];
}

/** Все мои записи Tempo за период, со всеми полями (постранично, не больше 5000). */
async function myWorklogsRange(accountId, from, to) {
  const out = [];
  for (let offset = 0; offset < 5000; offset += 1000) {
    const q = new URLSearchParams({ from, to, limit: '1000', offset: String(offset) });
    const r = await request(`/worklogs/user/${encodeURIComponent(accountId)}?${q}`);
    const page = r?.results || [];
    out.push(...page);
    if (page.length < 1000 || !r?.metadata?.next) break;
  }
  return out;
}

/**
 * Списать время в Tempo. activity — research | review | development | testing | attr:<любое другое значение атрибута>
 * | fill (добивка до нормы, без атрибута).
 * Если за эту дату в задаче уже есть своя запись с тем же видом работы — время дописывается в неё (merged: true).
 */
async function addWorklog({ issueId, accountId, seconds, date, startTime, description, activity }) {
  // добивка дня до нормы — обычная запись без атрибута «Claude AI …»: это не время Claude
  if (activity === 'fill') {
    return writeWorklog('/worklogs', {
      method: 'POST',
      body: {
        issueId: Number(issueId), authorAccountId: accountId, timeSpentSeconds: Math.round(seconds),
        startDate: date, startTime: startTime || '09:00:00', description: description || '',
      },
    });
  }
  const m = await claudeAttribute();
  const value = activityValue(m, activity);
  if (!value) throw new Error(`В атрибуте Tempo «${m.name || m.key}» нет значения для «${activity}»`);
  // своя запись в этой задаче за эту дату с тем же видом работы — дописываем время в неё
  const q = new URLSearchParams({ issueId: String(Number(issueId)), from: date, to: date, limit: '1000' });
  const findSame = async () => findMergeableWorklog((await request(`/worklogs?${q}`))?.results || [], { issueId, accountId, date, attrKey: m.key, value });
  const same = await findSame();
  if (same) {
    const body = mergedWorklogBody(same, { seconds, description });
    const w = await writeWorklog(`/worklogs/${same.tempoWorklogId}`, { method: 'PUT', body }, async () => {
      const now = await request(`/worklogs/${same.tempoWorklogId}`);
      return Number(now?.timeSpentSeconds) === body.timeSpentSeconds ? now : null;
    });
    return { ...(w || {}), tempoWorklogId: w?.tempoWorklogId || same.tempoWorklogId, merged: true };
  }
  // до отправки такой записи не было, поэтому найденная после сбоя — наша
  return writeWorklog('/worklogs', {
    method: 'POST',
    body: {
      issueId: Number(issueId), authorAccountId: accountId, timeSpentSeconds: Math.round(seconds),
      startDate: date, startTime: startTime || '09:00:00', description: description || '',
      attributes: [{ key: m.key, value }],
    },
  }, findSame);
}

module.exports = { check, reset, claudeAttribute, activities, addWorklog, daySchedule, myWorklogs, scheduleRange, myWorklogsRange, RETRY_MS };

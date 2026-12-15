// Tempo Timesheets REST API v4: списание времени с атрибутом вида работы («Claude AI Development» и т. п.).
// Токен — Tempo → Settings → API integration; хранится зашифрованным (safeStorage), как токен Jira.
const store = require('./store.cjs');
const { matchClaudeAttribute } = require('./logic.cjs');

function cfg() {
  const token = store.getSecret('tempoToken');
  if (!token) throw new Error('Tempo не настроен: добавьте API-токен Tempo в настройках');
  const base = (store.getSettings().tempo?.baseUrl || 'https://api.tempo.io/4').replace(/\/+$/, '');
  return { base, token };
}

async function request(path, { method = 'GET', body } = {}) {
  const { base, token } = cfg();
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Tempo ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.status === 204 ? null : res.json();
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
  return `атрибут «${m.name || m.key}»: найдено ${4 - m.missing.length} из 4${m.missing.length ? ` (нет: ${m.missing.join(', ')})` : ''}`;
}

/** Создать ворклог в Tempo. activity — research | review | development | testing. */
async function addWorklog({ issueId, accountId, seconds, date, startTime, description, activity }) {
  const m = await claudeAttribute();
  const value = m.values[activity];
  if (!value) throw new Error(`В атрибуте Tempo «${m.name || m.key}» нет значения для «${activity}»`);
  return request('/worklogs', {
    method: 'POST',
    body: {
      issueId: Number(issueId), authorAccountId: accountId, timeSpentSeconds: Math.round(seconds),
      startDate: date, startTime: startTime || '09:00:00', description: description || '',
      attributes: [{ key: m.key, value }],
    },
  });
}

module.exports = { check, reset, claudeAttribute, addWorklog };

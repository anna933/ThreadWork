// Slack: только отправка сообщения ревьюеру по кнопке, от имени пользователя (токен xoxp-…).
// Ленту и упоминания из Slack приложение не читает (docs/DECISIONS.md).
const store = require('./store.cjs');
const L = require('./logic.cjs');

// Имя не slackToken: токен старой ленты (search:read) при старте стирается
const SECRET = 'slackUserToken';
const USERS_TTL = 60 * 60000;

async function call(method, params = {}) {
  const token = store.getSecret(SECRET);
  if (!token) throw new Error('Slack не настроен: добавьте токен в настройках');
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: new URLSearchParams(params),
  });
  if (res.status === 429) throw new Error(`Slack просит подождать ${res.headers.get('retry-after') || '30'} с`);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!data.ok) throw new Error(L.slackErrorText(method, data));
  return data;
}

let users = null; // { at, list }
function reset() { users = null; }

function hasToken() { return store.hasSecret(SECRET); }

async function check() {
  const me = await call('auth.test');
  return `${me.user} · ${me.team}`;
}

/** Люди рабочего пространства → [{ id, name, email }], кэш на час. */
async function listUsers() {
  if (users && Date.now() - users.at < USERS_TTL) return users.list;
  const members = [];
  let cursor = '';
  do {
    const page = await call('users.list', { limit: 200, ...(cursor ? { cursor } : {}) });
    members.push(...(page.members || []));
    cursor = page.response_metadata?.next_cursor || '';
  } while (cursor);
  users = { at: Date.now(), list: L.slackPeople(members) };
  return users.list;
}

/** Личное сообщение от имени пользователя. */
async function sendDirect(userId, text) {
  if (!userId) throw new Error('Выберите получателя');
  if (!String(text || '').trim()) throw new Error('Сообщение пустое');
  const dm = await call('conversations.open', { users: userId });
  await call('chat.postMessage', { channel: dm.channel.id, text: L.slackEscape(text.trim()), unfurl_links: false, unfurl_media: false });
  return true;
}

module.exports = { SECRET, hasToken, check, reset, listUsers, sendDirect };

const store = require('./store.cjs');

// Упоминания в Slack через пользовательский токен (xoxp-…) с правом search:read.
async function call(method, params = {}) {
  const token = store.getSecret('slackToken');
  if (!token) throw new Error('Slack не настроен: добавьте токен в настройках');
  const res = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Slack ${method}: ${data.error}`);
  return data;
}

let identity = null;
async function whoami() {
  if (!identity) identity = await call('auth.test');
  return identity;
}
function reset() { identity = null; }

/** Последние сообщения, где меня упомянули. */
async function mentions() {
  const me = await whoami();
  const data = await call('search.messages', { query: `<@${me.user_id}>`, sort: 'timestamp', sort_dir: 'desc', count: 40 });
  return (data.messages?.matches || []).map((m) => ({
    id: `slack:${m.channel?.id}:${m.ts}`,
    source: 'slack',
    ts: Math.round(parseFloat(m.ts) * 1000),
    author: m.username || m.user,
    channel: m.channel?.is_im ? 'личные сообщения' : `#${m.channel?.name || '?'}`,
    text: cleanText(m.text),
    url: m.permalink,
  }));
}

function cleanText(t) {
  return String(t || '')
    .replace(/<@([A-Z0-9]+)(\|[^>]+)?>/g, (_, id, name) => (name ? '@' + name.slice(1) : '@' + id))
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .slice(0, 600);
}

module.exports = { whoami, mentions, reset, cleanText };

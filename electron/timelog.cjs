// Учёт фактического времени работы Claude по задачам — к списанию в Tempo («Claude AI …»).
// Несписанное копится по ключу задача|дата|вид работы; списанное хранится в истории.
const { EventEmitter } = require('events');
const store = require('./store.cjs');
const { localDate, CLAUDE_ACTIVITIES } = require('./logic.cjs');

const FILE = 'claudeTime';
const events = new EventEmitter();

function load() {
  const s = store.getState(FILE, null) || {};
  return { pending: s.pending || [], logged: s.logged || [] };
}
function save(s) {
  store.setState(FILE, { pending: s.pending, logged: s.logged.slice(-300) });
  events.emit('change', list());
}

/** Добавить ms работы вида activity по задаче key, начатой в момент at. */
function add(key, activity, ms, at = Date.now()) {
  if (!key || !CLAUDE_ACTIVITIES[activity] || !(ms > 0)) return;
  const s = load();
  const date = localDate(at);
  const id = `${key}|${date}|${activity}`;
  const e = s.pending.find((x) => x.id === id);
  if (e) { e.ms += ms; e.firstAt = Math.min(e.firstAt, at); e.lastAt = Date.now(); }
  else s.pending.push({ id, key, date, activity, ms, firstAt: at, lastAt: Date.now() });
  save(s);
}

/** Добавить разбивку { вид: мс } одного запуска. */
function addAll(key, acc, at) {
  for (const [a, ms] of Object.entries(acc || {})) add(key, a, ms, at);
}

function list() {
  const s = load();
  return { pending: s.pending.slice().sort((a, b) => b.lastAt - a.lastAt), logged: s.logged.slice(-100).reverse() };
}

function get(id) { return load().pending.find((x) => x.id === id) || null; }

function remove(ids) {
  const s = load();
  s.pending = s.pending.filter((x) => !ids.includes(x.id));
  save(s);
}

/** Записать списание в историю; накопленное по этой строке (если было) снимается целиком — его заменило решение человека. */
function markLogged(entry) {
  const s = load();
  if (entry.pendingId) s.pending = s.pending.filter((x) => x.id !== entry.pendingId);
  s.logged.push({ ...entry, at: Date.now() });
  save(s);
}

module.exports = { add, addAll, list, get, remove, markLogged, events };

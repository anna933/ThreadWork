// Время в чате запуска: когда отправлено сообщение, сколько шёл этап. Чистые функции — тест в test/logic.test.cjs.

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const pad = (n) => String(n).padStart(2, '0');

/** Время сообщения: «14:32» сегодня, «15 дек 14:32» в другой день. */
export function clock(t, now = Date.now()) {
  if (!t) return '';
  const d = new Date(t), n = new Date(now);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() !== n.getFullYear() ? ` ${d.getFullYear()}` : ''} ${hm}`;
}

/** Длительность: «12 с», «3 мин 05 с», «1 ч 07 мин», «2 дн 3 ч». */
export function durText(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} мин ${pad(s % 60)} с`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} ч ${pad(m % 60)} мин`;
  return `${Math.floor(h / 24)} дн ${h % 24} ч`;
}

/** Живой счётчик: «0:42», «12:05», «1:02:05». */
export function stopwatch(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

const startOf = (x) => (x.type === 'act' ? x.items[0]?.t : x.t);
const endOf = (x) => (x.type === 'act' ? x.items[x.items.length - 1]?.t : x.tEnd || x.t);

/**
 * Сообщения чата (user / claude / act) → те же сообщения с временем этапов:
 * - user.waitMs — сколько прошло от последнего действия Claude до моего сообщения;
 * - act.ms — сколько шёл блок действий (от предыдущего сообщения до последнего действия);
 * - turnMs у последнего ответа Claude в ходе (или у блока действий, если ответа текстом нет) —
 *   сколько Claude работал с моего сообщения (или с начала запуска) до последнего действия хода;
 * open — ход ещё идёт: последний ход не подписываем (его показывает живой счётчик).
 * Возвращает { chat, turnStart } — turnStart нужен живому счётчику идущего хода.
 */
export function timeChat(chat, { open = false } = {}) {
  const out = chat.map((x) => ({ ...x }));
  let turnStart = out.length ? startOf(out[0]) : null;
  let prevEnd = null;
  let label = -1; // кого подписать длительностью хода
  let turnEnd = null;
  const closeTurn = () => {
    if (label >= 0 && turnStart && turnEnd && turnEnd >= turnStart) out[label].turnMs = turnEnd - turnStart;
    label = -1; turnEnd = null;
  };
  out.forEach((x, i) => {
    if (x.type === 'user') {
      closeTurn();
      if (prevEnd && x.t) x.waitMs = Math.max(0, x.t - prevEnd);
      turnStart = x.t || turnStart;
    } else {
      if (x.type === 'act') {
        const from = prevEnd || startOf(x);
        const to = endOf(x);
        if (from && to) x.ms = Math.max(0, to - from);
      }
      // ход подписываем у последнего ответа текстом; блок действий — только если ответа не было
      // карточка плана и заметка о сжатии подпись хода не получают
      if (x.type === 'claude' || (x.type === 'act' && (label < 0 || out[label].type === 'act'))) label = i;
      turnEnd = endOf(x) || turnEnd;
    }
    prevEnd = endOf(x) || prevEnd;
  });
  if (!open) closeTurn();
  return { chat: out, turnStart };
}

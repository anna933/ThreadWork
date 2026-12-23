// Время Claude к списанию в Tempo. Чистые функции — тест в test/logic.test.cjs.

/** Минуты к списанию: всегда в большую сторону (14 мин 1 с → 15 мин), 0 только при нуле. */
export function minutesUp(ms) {
  const n = Number(ms) || 0;
  return n > 0 ? Math.ceil(n / 60000) : 0;
}

/**
 * Сколько минут задача уже за оценкой с учётом несписанного (est, spent — секунды Jira, всё списанное всеми; pendingMin — несписанные минуты в приложении).
 * Без оценки — 0 (сравнивать не с чем).
 */
export function overEstimateMin(task, pendingMin = 0) {
  const est = Number(task?.est) || 0;
  if (!est) return 0;
  const over = (Number(task.spent) || 0) + (Number(pendingMin) || 0) * 60 - est;
  return over > 0 ? Math.ceil(over / 60) : 0;
}

/**
 * Запас оценки в минутах: оценка − всё списанное в Jira − несписанное в приложении. Без оценки или при исчерпанной — 0.
 */
export function estimateRoomMin(task, pendingMin = 0) {
  const est = Number(task?.est) || 0;
  if (!(est > 0)) return 0;
  return Math.max(0, Math.floor((est - (Number(task.spent) || 0)) / 60) - (Number(pendingMin) || 0));
}

/** Несписанные минуты по задачам из списка времени Claude: { key: мин } — строки округляются вверх, как при списании. */
export function pendingByKey(pending = []) {
  const out = {};
  for (const p of pending) out[p.key] = (out[p.key] || 0) + minutesUp(p.ms);
  return out;
}

/**
 * Добивка дня до нормы в пределах оставшейся оценки задач.
 *  normMin    — норма дня (график Tempo, обычно 480);
 *  loggedMin  — { key: мин } уже в Tempo за этот день (мои записи, любые);
 *  rowsMin    — { key: мин } время Claude этого дня, отмеченное к списанию;
 *  pendingMin — { key: мин } всё несписанное в приложении по задаче (любые даты) — оно тоже съест оценку;
 *  tasks      — { key: { est, spent, mine } } из Jira (секунды);
 *  serviceKey — служебная задача для остатка, который не влез в оценки (без проверки оценки), или ''.
 * Добиваются только мои задачи с оценкой и запасом; доля — пропорционально работе за день (Tempo + Claude),
 * но не больше запаса; что упёрлось в запас — переходит на остальные. Время Claude не трогается.
 */
export function planDayFill({ normMin = 480, loggedMin = {}, rowsMin = {}, pendingMin = {}, tasks = {}, serviceKey = '' } = {}) {
  const sum = (o) => Object.values(o).reduce((n, v) => n + (Number(v) || 0), 0);
  const logged = sum(loggedMin);
  const claude = sum(rowsMin);
  const need = normMin - logged - claude;
  const keys = [...new Set([...Object.keys(loggedMin), ...Object.keys(rowsMin)])].filter((k) => (Number(loggedMin[k]) || 0) + (Number(rowsMin[k]) || 0) > 0);
  const skipped = [];
  const cands = [];
  for (const key of keys) {
    const t = tasks[key];
    if (key === serviceKey) continue;
    if (!t) { skipped.push({ key, reason: 'нет данных из Jira' }); continue; }
    if (!t.mine) { skipped.push({ key, reason: 'чужая' }); continue; }
    if (!(Number(t.est) > 0)) { skipped.push({ key, reason: 'нет оценки' }); continue; }
    const room = estimateRoomMin(t, pendingMin[key]);
    if (room <= 0) { skipped.push({ key, reason: 'оценка исчерпана' }); continue; }
    cands.push({ key, room, w: (Number(loggedMin[key]) || 0) + (Number(rowsMin[key]) || 0) });
  }
  const give = Object.fromEntries(cands.map((c) => [c.key, 0]));
  let left = Math.max(0, need);
  let act = cands.slice();
  while (left > 0 && act.length) {
    const W = act.reduce((n, c) => n + c.w, 0);
    const share = (c) => (W > 0 ? (left * c.w) / W : left / act.length);
    const capped = act.filter((c) => share(c) >= c.room - give[c.key]);
    if (capped.length) {
      for (const c of capped) { const add = c.room - give[c.key]; give[c.key] += add; left -= add; }
      act = act.filter((c) => !capped.includes(c));
      continue;
    }
    // ни одна доля не упёрлась в запас: целые минуты, остаток от округления — по наибольшей дробной части
    const parts = act.map((c) => ({ c, x: share(c) }));
    let used = 0;
    for (const p of parts) { const f = Math.floor(p.x); give[p.c.key] += f; used += f; }
    let rest = left - used;
    parts.sort((a, b) => (b.x % 1) - (a.x % 1) || a.c.key.localeCompare(b.c.key));
    for (const p of parts) { if (rest <= 0) break; give[p.c.key] += 1; rest -= 1; }
    left = 0;
  }
  const fill = cands.filter((c) => give[c.key] > 0).map((c) => ({ key: c.key, minutes: give[c.key], room: c.room }));
  if (left > 0 && serviceKey) { fill.push({ key: serviceKey, minutes: left, room: null, service: true }); left = 0; }
  return { normMin, logged, claude, need: Math.max(0, need), over: Math.max(0, -need), fill, short: left, skipped };
}

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseYmd = (s) => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, m - 1, d); };

/** Период табеля, в который попадает дата: неделя (пн–вс) или календарный месяц. */
export function periodRange(kind, date) {
  const d = parseYmd(date);
  if (kind === 'month') return { from: ymd(new Date(d.getFullYear(), d.getMonth(), 1)), to: ymd(new Date(d.getFullYear(), d.getMonth() + 1, 0)) };
  const mon = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
  return { from: ymd(mon), to: ymd(new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6)) };
}

/** Дата в соседнем периоде (dir = −1 / +1). */
export function shiftPeriod(kind, date, dir) {
  const d = parseYmd(date);
  if (kind === 'month') return ymd(new Date(d.getFullYear(), d.getMonth() + dir, 1));
  return ymd(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7 * dir));
}

/** Краткая запись времени для табеля: 45м, 7ч, 7ч 20м. */
export function fmtHM(min) {
  const m = Math.round(Number(min) || 0);
  if (m < 60) return `${m}м`;
  return m % 60 ? `${Math.floor(m / 60)}ч ${m % 60}м` : `${m / 60}ч`;
}

// Непрочитанные ответы Claude во вкладке «Разработка». Чистые функции — тест в test/logic.test.cjs.

const ACTIVE = ['running', 'preparing', 'queued'];

/**
 * Есть ли в чате ответ, который ещё не видели: Claude закончил ход (finishedAt)
 * позже, чем этот чат последний раз открывали (seen[id]). Пока Claude работает — не помечаем.
 */
export function isUnread(run, seen) {
  if (!run?.finishedAt || ACTIVE.includes(run.status)) return false;
  return run.finishedAt > ((seen || {})[run.id] || 0);
}

/**
 * Первый запуск функции: все уже законченные чаты считаем прочитанными,
 * чтобы после обновления не загорелся весь список. Возвращает новый объект.
 */
export function seedSeen(runs, seen) {
  const out = { ...(seen || {}) };
  for (const r of runs || []) if (r.finishedAt && !(out[r.id] >= r.finishedAt)) out[r.id] = r.finishedAt;
  return out;
}

/** Убрать записи о запусках, которых больше нет. */
export function pruneSeen(runs, seen) {
  const ids = new Set((runs || []).map((r) => r.id));
  return Object.fromEntries(Object.entries(seen || {}).filter(([id]) => ids.has(id)));
}

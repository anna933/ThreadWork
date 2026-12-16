// Время Claude к списанию в Tempo. Чистые функции — тест в test/logic.test.cjs.

/** Минуты к списанию: всегда в большую сторону (14 мин 1 с → 15 мин), 0 только при нуле. */
export function minutesUp(ms) {
  const n = Number(ms) || 0;
  return n > 0 ? Math.ceil(n / 60000) : 0;
}

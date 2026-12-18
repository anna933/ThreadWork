// Какой чат открыть во вкладке «Разработка», когда переход не указал конкретный. Тест в test/logic.test.cjs.

const ACTIVE = ['running', 'preparing', 'queued'];

/** «Не мои» — ревью MR коллег; всё остальное (мои задачи, саморевью, подключённые сессии) — «Мои». */
export const isOthers = (r) => r.line === 'review' && !r.self;

/** Claude ждёт моего решения: вопрос, замечания, апрув или публикация плана. */
export const waitsForMe = (r) => !!(r.needsAnswer
  || (r.findingAsks || []).some((a) => a.state === 'ask')
  || (r.approvalAsks || []).some((a) => a.state === 'ask')
  || r.planAsk?.state === 'ask');

/**
 * Чат по умолчанию в разделе (scope 'mine' | 'others'): сначала тот, где Claude сейчас работает,
 * потом тот, что ждёт меня, иначе самый свежий. Список уже отсортирован — свежие сверху.
 */
export function pickRun(runs, scope = 'mine') {
  const l = (runs || []).filter((r) => (scope === 'others') === isOthers(r));
  return l.find((r) => ACTIVE.includes(r.status)) || l.find(waitsForMe) || l[0] || null;
}

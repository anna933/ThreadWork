// Подпись запуска в интерфейсе — как runJobLabel / devBusy в electron/logic.cjs (тесты там).
// Задача = один чат (id = KEY, task: true); отдельный чат только у ревью MR коллег (review:KEY).

const ACTIVE = ['running', 'preparing', 'queued'];

export const isColleagueReview = (r) => r?.line === 'review' && !r.self;

/** Чат задачи (план, разработка по линиям, замечания, саморевью). */
export const taskRunOf = (runs) => (runs || []).find((r) => r.task) || null;

/** Чем занят (или был занят последним) чат задачи: план, hq/dev, конфликт, замечания, саморевью. */
export function runJobLabel(r) {
  if (!r) return '';
  if (isColleagueReview(r)) return 'ревью';
  const k = r.kind || r.jobKind;
  if (k === 'plan' || r.line === 'plan') return 'план';
  if (k === 'review' || k === 'publish' || r.line === 'review') return 'саморевью';
  if (k === 'conflict') return 'конфликт';
  if (k === 'threads' || k === 'reviewfix') return 'замечания';
  return r.line || (r.imported ? 'Claude Code' : 'задача');
}

/** Остальные этапы чата задачи кроме главного — для метки: «📝 план в Jira / разработка / ревью». */
export const otherStages = (r, main) => (r?.stages || []).filter((x) => x !== main);

/** Идёт ли сейчас в чате задачи план (составляется, ждёт ответа) — для кнопок плана. */
export const planActive = (r) => !!r && (r.kind === 'plan') && ACTIVE.includes(r.status);
export const isActive = (r) => !!r && ACTIVE.includes(r.status);

// Сообщение ревьюеру в Slack: кому и о каких MR.

/** Ревьюер текущего уровня Code Review: { id, name, me } или null, если задача не в ревью. */
export function currentReviewer(i) {
  if (i.level !== 1 && i.level !== 2) return null;
  const r = i.reviewers || {};
  return i.level === 1
    ? { id: r.l1Id || '', name: r.l1 || '', me: !!r.meL1 }
    : { id: r.l2Id || '', name: r.l2 || '', me: !!r.meL2 };
}

export function openMrs(i) { return i.mrs.filter((m) => m.state === 'opened'); }

/** Кнопка — у моей задачи в Code Review с открытыми MR, если ревьюер уровня не я. */
export function canAskReview(i) {
  return !!i.assignedToMe && !!i.level && !currentReviewer(i).me && openMrs(i).length > 0;
}

/** Текст по умолчанию; в окне его можно поправить. */
export function reviewMessage(i) {
  const mrs = openMrs(i);
  return [
    `Привет! Посмотри, пожалуйста, MR по задаче ${i.key} «${i.summary}» (Code Review Level ${i.level}):`,
    ...mrs.map((m) => `• ${m.ref} → ${m.target_branch}${m.draft ? ' (draft)' : ''}: ${m.url}`),
    `Задача: ${i.url}`,
  ].join('\n');
}

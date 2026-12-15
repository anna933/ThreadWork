// Поиск по задачам: общий для «Доски» и «В разработке». Чистые функции — тест в test/logic.test.cjs.

/** Текст, по которому ищется задача доски: ключ, название, статус, исполнитель, тип, MR (ref, заголовок, ветка). */
export function issueSearchText(i) {
  const mrs = (i.mrs || []).map((m) => `${m.ref || ''} ${m.title || ''} ${m.source_branch || ''}`);
  return [i.key, i.summary, i.status, i.assignee, i.type, i.priority, ...mrs].filter(Boolean).join(' ');
}

/** Текст, по которому ищется запуск: ключ, название, линия, ветки репозиториев, каталог, последний ответ. */
export function runSearchText(r) {
  const repos = (r.repos || []).map((x) => `${x.name || ''} ${x.branch || ''}`);
  return [r.key, r.summary, r.line, r.imported ? 'Claude Code' : '', r.imported?.branch, r.cwd, ...repos, r.lastText].filter(Boolean).join(' ');
}

/**
 * Совпадает ли текст с запросом: каждое слово запроса должно встретиться (в любом порядке, без учёта регистра).
 * Номер без префикса («6979») находит NHQ-6979. Пустой запрос — совпадает всё.
 */
export function matchesQuery(text, query) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = String(text || '').toLowerCase().replace(/ё/g, 'е');
  return words.every((w) => hay.includes(w.replace(/ё/g, 'е')));
}

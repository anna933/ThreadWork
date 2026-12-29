// Отмена сообщения в чате запуска («Стоп» у поля ввода). Чистая логика — тест в test/logic.test.cjs.

/**
 * Что вернуть в поле ввода после «Стоп»: { text, files } отправленного сообщения или null.
 * sent — { text, files, at } последней отправки из этого окна, log — лог запуска.
 * null, если Claude уже ответил на сообщение или после него началась другая работа: тогда остановили не его.
 */
export function cancelledMessage(log, sent) {
  if (!sent) return null;
  const after = (log || []).filter((e) => e.t >= sent.at);
  if (after.some((e) => e.kind === 'result')) return null;
  // само сообщение — первая запись «user»; вторая — уже новое задание
  if (after.filter((e) => e.kind === 'user').length > 1) return null;
  if (after.some((e) => e.kind === 'info' && String(e.text || '').startsWith('Из очереди:'))) return null;
  return { text: sent.text, files: sent.files || [] };
}

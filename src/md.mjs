// Разбор markdown на блоки для чата: блоки кода ``` / ~~~ отдельно от обычных строк.

/**
 * Текст → [{ type: 'line', text } | { type: 'code', lang, text }].
 * Ограда может стоять с отступом (внутри пункта списка): отступ снимается со строк кода.
 * Незакрытый блок идёт до конца текста — как в CommonMark.
 */
export function mdBlocks(text) {
  const out = [];
  let code = null;
  for (const raw of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    if (code) {
      const close = raw.match(/^(\s*)(`{3,}|~{3,})\s*$/);
      if (close && close[2][0] === code.fence[0] && close[2].length >= code.fence.length) {
        out.push({ type: 'code', lang: code.lang, text: code.lines.join('\n') });
        code = null;
      } else {
        code.lines.push(raw.slice(Math.min(code.indent, raw.length - raw.trimStart().length)));
      }
      continue;
    }
    const open = raw.match(/^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/);
    if (open) code = { indent: open[1].length, fence: open[2], lang: open[3] || '', lines: [] };
    else out.push({ type: 'line', text: raw });
  }
  if (code) out.push({ type: 'code', lang: code.lang, text: code.lines.join('\n') });
  return out;
}

/**
 * Блок кода с находками ревью {"findings":[{severity,file,line,title,body}]} → список для карточек.
 * Не находки или JSON не разобрался (ответ ещё пишется) → null, блок показывается как код.
 * Служебное «mr-review [minor]» в начале текста убирается: важность видна меткой. В GitLab уходит исходный текст.
 */
export function findingsOf(block) {
  if (block?.type !== 'code' || !/^(json)?$/i.test(block.lang || '') || !/"findings"/.test(block.text)) return null;
  let j;
  try { j = JSON.parse(block.text); } catch { return null; }
  if (!Array.isArray(j?.findings)) return null;
  return j.findings.filter((f) => f && (f.title || f.body)).map((f) => ({
    severity: String(f.severity || '').toLowerCase(),
    file: String(f.file || ''),
    line: Number(f.line) || null,
    title: String(f.title || ''),
    body: String(f.body || '').replace(/^\s*mr-review\s*\[[^\]\n]*\]\s*/i, ''),
  }));
}

/** Моноширинный текст Jira wiki {{x}} → markdown `x` (вне блоков кода). Пересказ задачи часто копирует разметку описания. */
export function jiraMonoToMd(text) {
  return mdBlocks(text).map((b) => (b.type === 'code'
    ? '```' + b.lang + '\n' + b.text + '\n```'
    : b.text.replace(/\{\{([^{}\n`]+?)\}\}/g, (_, x) => '`' + x + '`'))).join('\n');
}

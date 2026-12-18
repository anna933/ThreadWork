// Чат запуска в виде чата Claude: ответы текстом, свёрнутые группы действий со сводкой
// («Выполнено 2 команды, прочитал 3 файла»), строки инструментов с результатом, карточка плана (TodoWrite)
// и живая строка «что Claude делает сейчас». Чистые функции — тест в test/logic.test.cjs.

/** plural(2, ['команда', 'команды', 'команд']) → 'команды' */
export function plural(n, [one, few, many]) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}

const OLD_PREFIX = [['$ ', 'cmd'], ['Читает ', 'read'], ['Правит ', 'edit'], ['Создаёт ', 'write'], ['Ищет ', 'search'], ['Файлы ', 'search'], ['План: ', 'todo']];

/** Вид инструмента для сводки и значка; у старых записей лога имени нет — по тексту. */
export function toolCategory(e) {
  const n = e?.name || '';
  if (!n) { const hit = OLD_PREFIX.find(([p]) => String(e?.text || '').startsWith(p)); return hit ? hit[1] : 'other'; }
  if (n === 'Bash' || n === 'PowerShell') return 'cmd';
  if (n === 'Read') return 'read';
  if (n === 'Edit' || n === 'MultiEdit' || n === 'NotebookEdit') return 'edit';
  if (n === 'Write') return 'write';
  if (n === 'Grep' || n === 'Glob') return 'search';
  if (n === 'WebFetch' || n === 'WebSearch') return 'web';
  if (n === 'Agent' || n === 'Task') return 'agent';
  if (n === 'TodoWrite') return 'todo';
  if (n === 'ToolSearch') return 'tools';
  if (n === 'Skill') return 'skill';
  if (n.startsWith('mcp__')) return 'mcp';
  return 'other';
}

export const TOOL_ICON = { cmd: '›_', read: '▤', edit: '✎', write: '✚', search: '⌕', web: '◎', agent: '✦', todo: '☑', tools: '⚒', skill: '★', mcp: '⧉', other: '•', line: '·' };

const isResult = (e) => (e.kind === 'toolres' || e.kind === 'error') && e.id;

/**
 * Лог запуска → элементы чата:
 * user / claude (ответ текстом, итог подписывает последний ответ) / act (группа действий подряд) /
 * plan (последний план TodoWrite — карточкой на своём месте) / note (сжатие контекста).
 * В группе: { kind: 'tool', e, res, children } — вызов, его результат и действия субагента; { kind: 'line', e } — служебная строка.
 */
export function buildChat(log) {
  const results = new Map();
  const children = new Map();
  let lastTodo = null;
  for (const e of log || []) {
    if (isResult(e)) results.set(e.id, e);
    else if (e.kind === 'tool' && e.parent) { if (!children.has(e.parent)) children.set(e.parent, []); children.get(e.parent).push(e); }
    if (e.kind === 'tool' && !e.parent && (e.name === 'TodoWrite' || (!e.name && String(e.text || '').startsWith('План: ')))) lastTodo = e;
  }
  const out = [];
  let act = null;
  const flush = () => { if (act) { out.push(act); act = null; } };
  const add = (item) => {
    act ||= { type: 'act', items: [], errors: 0 };
    act.items.push(item);
    if (item.res?.kind === 'error' || item.e.kind === 'error') act.errors++;
  };
  for (const e of log || []) {
    if (e.parent || isResult(e)) continue;
    if (e.kind === 'user') { flush(); out.push({ type: 'user', text: e.text, t: e.t }); continue; }
    if (e.kind === 'text') { flush(); out.push({ type: 'claude', text: e.text, t: e.t }); continue; }
    if (e.kind === 'result') {
      flush();
      const last = out[out.length - 1];
      const meta = { costUsd: e.costUsd, turns: e.turns, isError: e.isError };
      // итог обычно повторяет последний ответ — не дублируем, а подписываем его
      if (last?.type === 'claude' && last.text.trim() === String(e.text || '').trim()) { last.meta = meta; last.tEnd = e.t; continue; }
      if (e.text) out.push({ type: 'claude', text: e.text, t: e.t, meta });
      continue;
    }
    if (e.kind === 'compact') { flush(); out.push({ type: 'note', text: e.text, t: e.t }); continue; }
    if (e === lastTodo && e.todos) { flush(); out.push({ type: 'plan', todos: e.todos, t: e.t }); continue; }
    if (e.kind === 'tool') add({ kind: 'tool', e, res: e.id ? results.get(e.id) : undefined, children: e.id ? children.get(e.id) || [] : [], t: e.t });
    else add({ kind: 'line', e, t: e.t });
  }
  flush();
  return out;
}

/** Сводка свёрнутой группы: «Выполнено 2 команды, прочитал 3 файла, Использовано: atlassian». */
export function groupSummary(items) {
  const c = {}; const files = { edit: new Set(), write: new Set() }; const servers = new Set(); const skills = new Set();
  let lines = 0;
  for (const it of items || []) {
    if (it.kind !== 'tool') { lines++; continue; }
    const k = toolCategory(it.e);
    c[k] = (c[k] || 0) + 1;
    if (k === 'edit' || k === 'write') files[k].add(it.e.detail || it.e.text);
    if (k === 'mcp') servers.add(it.e.server || 'MCP');
    if (k === 'skill') skills.add(String(it.e.label || '').replace(/^Навык\s*/, '') || '?');
  }
  const p = [];
  if (c.cmd) p.push(c.cmd === 1 ? 'выполнена 1 команда' : `выполнено ${c.cmd} ${plural(c.cmd, ['команда', 'команды', 'команд'])}`);
  if (c.read) p.push(`прочитал ${c.read} ${plural(c.read, ['файл', 'файла', 'файлов'])}`);
  if (c.edit) { const n = files.edit.size; p.push(`изменил ${n} ${plural(n, ['файл', 'файла', 'файлов'])}`); }
  if (c.write) { const n = files.write.size; p.push(`создал ${n} ${plural(n, ['файл', 'файла', 'файлов'])}`); }
  if (c.search) p.push(`искал ${c.search} ${plural(c.search, ['раз', 'раза', 'раз'])}`);
  if (c.web) p.push(`${c.web} ${plural(c.web, ['веб-запрос', 'веб-запроса', 'веб-запросов'])}`);
  if (c.agent) p.push(`запустил ${c.agent} ${plural(c.agent, ['агента', 'агентов', 'агентов'])}`);
  if (c.skill) p.push(`навык ${[...skills].join(', ')}`);
  if (c.tools) p.push('инструменты загружены');
  if (c.todo) p.push('план обновлён');
  if (c.mcp) p.push(`использовано: ${[...servers].join(', ')}`);
  if (c.other) p.push(`ещё ${c.other} ${plural(c.other, ['действие', 'действия', 'действий'])}`);
  if (!p.length) {
    const last = [...(items || [])].reverse().find((it) => it.e?.text);
    return last ? String(last.e.text).split('\n')[0].slice(0, 140) : `${lines} ${plural(lines, ['строка', 'строки', 'строк'])}`;
  }
  const s = p.join(', ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Подпись строки инструмента (у старых записей — прежний текст). */
export const toolLabel = (e) => e?.label || String(e?.text || '').split('\n')[0];

/**
 * Что Claude делает прямо сейчас: последний вызов основного агента без результата
 * (у агента — его последнее действие). → { label, t } или null.
 */
export function liveStatus(log) {
  const done = new Set();
  for (const e of log || []) if (isResult(e)) done.add(e.id);
  for (let i = (log || []).length - 1; i >= 0; i--) {
    const e = log[i];
    if (e.kind === 'user' || e.kind === 'result') return null;
    if (e.kind !== 'tool' || e.parent) continue;
    if (!e.id || done.has(e.id)) return null;
    if (toolCategory(e) === 'agent') {
      const sub = log.filter((x) => x.kind === 'tool' && x.parent === e.id).pop();
      return { label: `${toolLabel(e)}${sub ? ` · ${toolLabel(sub)}` : ''}`, t: e.t };
    }
    if (toolCategory(e) === 'todo') return null;
    return { label: toolLabel(e), t: e.t };
  }
  return null;
}

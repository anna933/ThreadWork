// Что разрешит правило permissions.allow — текст для окна подтверждения в карточке разрешения.
export function ruleScope(label) {
  const s = String(label || '');
  const m = /^(Bash|PowerShell)\((.+?)(?::\*| \*)\)$/.exec(s);
  if (m && !m[2].includes('*')) return `все команды ${m[1]}, которые начинаются с «${m[2].trim()}»`;
  if (s === 'Bash' || s === 'PowerShell') return `любые команды ${s}`;
  const t = /^([\w-]+)\((.*)\)$/.exec(s);
  if (t) return `вызовы ${t[1]} по шаблону «${t[2]}»`;
  return `любые вызовы инструмента ${s}`;
}

// Подсказка скиллов по «/» в поле чата.

/** Что набрано после «/» в начале сообщения; null — подсказка не нужна (нет «/» или уже пробел после имени). */
export function slashQuery(msg) {
  const m = /^\/(\S*)$/.exec(String(msg || ''));
  return m ? m[1] : null;
}

/** Скиллы под запрос: сначала имя (или часть после «плагин:») начинается с него, потом содержит, потом совпадение в описании. */
export function filterSkills(list, q, limit = 50) {
  const s = String(q || '').toLowerCase();
  const rank = (x) => {
    const n = x.name.toLowerCase();
    const short = n.includes(':') ? n.slice(n.lastIndexOf(':') + 1) : n;
    if (!s) return 0;
    if (n.startsWith(s) || short.startsWith(s)) return 0;
    if (n.includes(s)) return 1;
    if (String(x.description || '').toLowerCase().includes(s)) return 2;
    return -1;
  };
  return (list || []).map((x, i) => ({ x, r: rank(x), i })).filter((o) => o.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i).slice(0, limit).map((o) => o.x);
}

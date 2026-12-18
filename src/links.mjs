/**
 * Ссылки в тексте ответа: [текст](https://…) и голые https://… → куски [{ text }, { text, url }].
 * Хвостовая пунктуация (точка, запятая, закрывающая скобка без пары) в ссылку не входит.
 * Чистая логика без React — тест в test/logic.test.cjs.
 */
const LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"'`]+/g;

function trimUrl(url) {
  let u = url;
  for (;;) {
    const last = u.slice(-1);
    if (/[.,;:!?'"»…]/.test(last)) { u = u.slice(0, -1); continue; }
    // «)» оставляем, только если в ссылке есть парная «(» (как в Википедии)
    if (last === ')' && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) { u = u.slice(0, -1); continue; }
    return u;
  }
}

export function splitLinks(s) {
  const text = String(s || '');
  const out = [];
  let pos = 0;
  for (const m of text.matchAll(LINK_RE)) {
    let start = m.index;
    let raw = m[0];
    let part;
    if (m[1]) part = { text: m[1], url: m[2] };
    else { raw = trimUrl(raw); part = { text: raw, url: raw }; }
    if (start > pos) out.push({ text: text.slice(pos, start) });
    out.push(part);
    pos = start + raw.length;
  }
  if (pos < text.length) out.push({ text: text.slice(pos) });
  return out;
}

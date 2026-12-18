// MR запуска для кнопки «Открыть MR»: что знает сам запуск, а если ничего — MR его задачи из доски и очереди ревью.

const add = (list, m) => {
  if (m?.url && /^https?:\/\//.test(m.url) && !list.some((x) => x.url === m.url)) list.push({ ref: m.ref || m.url, url: m.url });
};

/**
 * run — запуск (mrLinks, approvalAsks, findingAsks, reviewResults); issues — задачи доски и очереди ревью ({ key, mrs }).
 * Возвращает [{ ref, url }] без повторов. MR задачи из списков берутся только открытые, если они есть.
 */
export function runMrs(run, issues = []) {
  const out = [];
  for (const m of run?.mrLinks || []) add(out, m);
  for (const m of [...(run?.approvalAsks || []), ...(run?.findingAsks || []), ...(run?.reviewResults || [])]) add(out, m);
  if (out.length || !run?.key) return out;
  const mrs = issues.filter((i) => i?.key === run.key).flatMap((i) => i.mrs || []);
  const opened = mrs.filter((m) => m.state === 'opened');
  for (const m of opened.length ? opened : mrs) add(out, m);
  return out;
}

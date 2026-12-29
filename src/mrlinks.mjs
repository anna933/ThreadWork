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

const ACTIVE = ['queued', 'preparing', 'running'];

/**
 * Чат ревью для карточки задачи: свой (review:KEY) или другой задачи, если тот же MR ревьюится или ждёт решения там.
 * Идущее ревью важнее ждущего решения, ждущее — важнее своего законченного. mrs — MR задачи.
 */
export function reviewRunFor(runs, key, mrs = []) {
  const urls = new Set(mrs.map((m) => m.url));
  const own = runs.find((r) => r.line === 'review' && r.key === key);
  const all = [own, ...runs.filter((r) => r.line === 'review' && r !== own)].filter(Boolean);
  const active = (r) => ACTIVE.includes(r.status) && (r === own || (r.reviewUrls || []).some((u) => urls.has(u)));
  const asks = (r) => [...(r.approvalAsks || []), ...(r.findingAsks || [])].some((a) => a.state === 'ask' && (r === own || urls.has(a.url)));
  return all.find(active) || all.find(asks) || own || null;
}

/** Ссылка на задачу в Jira. Ключ не похож на задачу (подключённая сессия без задачи) или нет адреса Jira — ''. */
export function taskUrl(key, baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(base) && /^[A-Z][A-Z0-9_]*-\d+$/.test(key || '') ? `${base}/browse/${key}` : '';
}

/**
 * Что в ветках запуска ещё не в GitLab — для карточки «Ждёт пуша» в чате и метки в списке.
 * Ревью и план веток не пушат; у идущего агента коммиты ещё меняются — тогда ничего.
 * Возвращает [{ name, branch, worktree, unpushed, uncommitted, subDrift }] только по репозиториям с незапушенными
 * коммитами, незакоммиченными правками или сабмодулями не на пине коммита (subDrift — [{ path, pinned, actual }]).
 * Неотслеживаемые файлы — сборочные хвосты, их не считаем.
 */
export function pushWaits(run) {
  if (!run || run.line === 'review' || run.line === 'plan') return [];
  if (['running', 'preparing', 'queued'].includes(run.status)) return [];
  return (run.repos || [])
    .filter((r) => r.git && (r.git.unpushed > 0 || r.git.uncommitted > 0 || r.git.subDrift?.length > 0))
    .map((r) => ({
      name: r.name, branch: r.branch, worktree: r.worktree,
      unpushed: r.git.unpushed || 0, uncommitted: r.git.uncommitted || 0, subDrift: r.git.subDrift || [],
    }));
}

/** Команда, которая переводит папки сабмодулей на пины текущего коммита (не трогает сам коммит). */
export function submoduleUpdateCmd(worktree, paths) {
  const q = (s) => `"${String(s).replace(/"/g, '')}"`;
  return `git -C ${q(worktree)} submodule update ${(paths || []).map(q).join(' ')}`.trim();
}

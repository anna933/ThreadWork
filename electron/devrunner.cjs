const { spawn, execFile } = require('child_process');
const { app } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const store = require('./store.cjs');
const jira = require('./jira.cjs');
const gitlab = require('./gitlab.cjs');
const prompts = require('./prompt.cjs');
const { splitSharedReviews, isAuthError, missingToolMessage, mrLinksOf, mergeTaskRuns, runJobLabel, stageOfJob, withStage, taskStages, withAllowRule, rulesFromAllow, parseRule, ruleVariants, validRule, ruleFromAi, askQuestions, questionInput, reviewAskMode } = require('./logic.cjs');
const { refreshPath } = require('./envpath.cjs');
const { parseStreamLine, splitToolList, permissionArgs, branchName, projectForIssue, lineForTarget, suggestDevLine, reopenInfo, quoteCmdArg, normalizeRepoUrl, submoduleProjects, pushOrder, mergedMrFor, freeTaskBranch, parseGitStatus, parseQuestions, approvalBlockers, NEUTRAL_NOTE, parseFindings, createActivityClock, updateContext, updateAgents, replyDoneAt, wallClockTime, sessionMeta, sessionStats, sessionToLog, isUnder, reviewWorktreePath, devWorktreePath, resolveWikiDir, effortFor, lastEffort, safeFileName, withAttachments, parseComponents, planComponents, lastTaskPlan, markdownToJiraWiki, TASK_PLAN_START, TASK_PLAN_END, TASK_PLAN_SIGNATURE, findJiraPlan, pickTaskPlan, PERM_TOOL_FULL, permissionMcpConfig, permissionRule, permissionAllowed, isTaskFileEdit, permissionReply, describePermission } = require('./logic.cjs');
const { startBroker } = require('./permbroker.cjs');
const summarizer = require('./summary.cjs');

// вложения из чата: не больше 10 файлов по 25 МБ за сообщение
const MAX_ATTACH_COUNT = 10;
const MAX_ATTACH_BYTES = 25 * 1024 * 1024;
const attachDir = (r) => path.join(app.getPath('userData'), 'attachments', String(r.id).replace(/[^\w.-]/g, '_'));

/** ~/.claude/settings.json — чтобы показать усилие (effort), которое Claude Code возьмёт по умолчанию. */
function ccSettings() {
  try { return JSON.parse(fs.readFileSync(path.join(require('os').homedir(), '.claude', 'settings.json'), 'utf8')); } catch { return {}; }
}
const timelog = require('./timelog.cjs');

// /mr-review спрашивает через AskUserQuestion, а в фоне спросить некого — передаём заранее данное разрешение.
// Одной строкой и без %: аргумент идёт через cmd.exe.
const REVIEW_SYSTEM_PROMPT = [
  'This is a non-interactive run started from the ThreadWork desktop app; AskUserQuestion is unavailable and nobody will answer questions.',
  'The user has pre-authorized posting: at step 9 of /mr-review choose "Post all" and post every finding without asking;',
  'at step 12 post the Summary note, re-run the merge gate, and KEEP the review worktree - do NOT remove it (choose the option that keeps the worktree; the user removes worktrees themselves) and give its path in the final report.',
  'Never switch the branch of the main working tree. If something is unclear, make the safest reasonable choice and mention it in the final report.',
  'Other reviews may run in parallel in this same clone: if a git command fails because a .lock file exists or another git process is running, wait a few seconds and retry the same command, up to 3 times.',
  'Finish with a short report in Russian: how many findings by severity were posted, the verdict, and the MR link.',
].join(' ');
// worktree ревью никогда не удаляем (просьба пользователя: удаляет вручную) — и у своих MR, и у чужих
const REVIEW_SELF_SYSTEM_PROMPT = REVIEW_SYSTEM_PROMPT;
// Сборка и тесты .NET Framework из skill threadwork-develop (MSBuild, vstest) — добавляются к разрешённым командам разработки
// Чтение Jira/Confluence через коннекторы claude.ai: в режиме -p инструмент вне --allowedTools отклоняется,
// и агент считал коннектор «не авторизованным». Остальное (в том числе запись в Jira) — по разрешениям из ~/.claude/settings.json.
const JIRA_READ_TOOLS = ["claude_ai_Atlassian", "claude_ai_Atlassian_MCP"].flatMap((srv) => [
  "getJiraIssue", "searchJiraIssuesUsingJql", "listJiraIssueComments", "getJiraIssueRemoteIssueLinks", "getAccessibleAtlassianResources",
  "atlassianUserInfo", "getConfluencePage", "searchConfluenceUsingCql", "searchConfluence", "getConfluenceContent", "search", "fetch",
].map((t) => `mcp__${srv}__${t}`)).join(" ");
// План задачи: файлы, история git, Jira/Confluence — поверх разрешений Claude Code пользователя (промпт просит ничего не менять)
const PLAN_TOOLS = ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git grep:*)', 'Bash(git blame:*)', 'Bash(ls:*)', ...JIRA_READ_TOOLS.split(' ')].join(',');
const PLAN_SIGNATURE = TASK_PLAN_SIGNATURE; // план в Jira — на английском
// почему разработку без плана не начинаем (pickTaskPlan → reason)
const PLAN_BLOCK = {
  none: 'У задачи нет плана. Сначала составь его кнопкой «📝 План» — разработка пойдёт по нему.',
  questions: 'В плане задачи остались вопросы — ответь на них в чате плана.',
  busy: 'План задачи ещё составляется — дождись его.',
};
const DEV_EXTRA_TOOLS = 'Bash(MSBuild.exe:*) Bash(msbuild:*) Bash(vstest.console.exe:*) Bash(nuget:*) Bash(cd:*) Bash(ls:*) Bash(cat:*)' + ' ' + JIRA_READ_TOOLS;

/** Текст skill threadwork-develop без frontmatter: сначала пользовательская версия (~/.claude/skills), потом встроенная. */
function loadSkill() {
  const candidates = [
    path.join(require('os').homedir(), '.claude', 'skills', 'threadwork-develop', 'SKILL.md'),
    path.join(__dirname, '..', 'skills', 'threadwork-develop', 'SKILL.md'),
  ];
  for (const p of candidates) {
    try { return fs.readFileSync(p, 'utf8').replace(/^---[\s\S]*?\n---\s*\n/, '').trim(); } catch { /* следующий */ }
  }
  return '';
}

// Раунд 3+ ревью: новые замечания не публикуются, а возвращаются человеку на решение (одной строкой, без %: идёт через cmd.exe)
const REVIEW_ASK_SYSTEM_PROMPT = [
  'This is a non-interactive run started from the ThreadWork desktop app; AskUserQuestion is unavailable and nobody will answer questions.',
  'NEW findings must NOT be posted automatically: the human decides (this MR already had two or more review rounds, or the user turned off auto-posting of findings).',
  'Do the follow-up recheck of the earlier threads as instructed (resolve fixed ones, reply on unfixed ones) - that part is pre-authorized.',
  'Then: if there are NO new findings, post the Summary note and re-run the merge gate (step 12) and KEEP the review worktree (do not remove it).',
  'If there ARE new findings: post none of them, do not post the Summary, keep the review worktree, and end your answer with a fenced json block',
  '{"findings":[{"severity":"critical|major|minor|trivial","file":"path or empty","line":123,"title":"short title","body":"the exact comment body you would post, starting with mr-review [severity]"}]} and stop.',
  'Never switch the branch of the main working tree. Report in Russian.',
].join(' ');

const REVIEW_TOOLS = 'Bash(glab mr view:*),Bash(glab api:*),Bash(glab mr note:*),Bash(git fetch:*),Bash(git worktree:*),Bash(git remote:*),Bash(git submodule:*),Bash(git -c protocol.file.allow=always submodule:*),Bash(git checkout --detach:*),Bash(git diff:*),Bash(git show:*),Bash(git ls-tree:*),Bash(git log:*),Bash(jq:*),Bash(grep:*),Bash(cd:*),Read,Grep,Glob,' + JIRA_READ_TOOLS.replace(/ /g, ',');

// записей лога: у каждого инструмента теперь и вызов, и результат (обрезанный) — запас вдвое больше прежнего
const MAX_LOG = 2500;
const isWin = process.platform === 'win32';
const ACTIVE = ['preparing', 'running'];

function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const call = (retried) => execFile(cmd, args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT' && !retried && refreshPath()) return call(true);
      if (err) return reject(new Error(missingToolMessage(cmd, err) || `${cmd} ${args.join(' ')}: ${(stderr || err.message).trim().slice(0, 800)}`));
      resolve(stdout.trim());
    });
    call(false);
  });
}
const git = (cwd, args) => run('git', ['-C', cwd, ...args]);

/** Удалить папку целиком, включая read-only файлы git на Windows. */
function rmForce(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    const walk = (p) => {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        const f = path.join(p, e.name);
        try { fs.chmodSync(f, 0o666); } catch { /* ignore */ }
        if (e.isDirectory()) walk(f);
      }
    };
    walk(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Сколько ждать обычного выхода Claude после итога, прежде чем завершить процесс ради нового сообщения. */
const EXIT_GRACE_MS = 3000;

/** Завершить процесс Claude вместе с его командами. */
function killTree(child) {
  if (isWin) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else child.kill('SIGTERM');
}

/** Итог одного процесса Claude → статус запуска. */
function statusOf(out) {
  if (out.stopped) return 'stopped';
  if (out.result) return out.result.isError ? 'failed' : 'done';
  return out.code === 0 ? 'done' : 'failed';
}
const gitOk = (cwd, args) => git(cwd, args).then(() => true, () => false);

/** Папка worktree, где ветка уже открыта (git worktree list), или null. */
async function worktreeOf(repoPath, branch) {
  const out = await git(repoPath, ['worktree', 'list', '--porcelain']).catch(() => '');
  let cur = null;
  for (const line of String(out).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) cur = line.slice(9).trim();
    else if (line === `branch refs/heads/${branch}` && cur && fs.existsSync(cur)) return cur;
  }
  return null;
}

/**
 * Одна задача = один запуск (id = KEY) = один чат и одна сессия Claude: план, разработка по всем линиям (hq/dev),
 * конфликты, замечания, сообщения, подключённая сессия Claude Code и саморевью. Папка задачи worktreesDir/KEY,
 * worktree линии — KEY/<линия>/<репозиторий>. Отдельным чатом остаётся только ревью MR коллег (review:KEY).
 * Пока агент занят, новые задания по задаче встают в её очередь и идут в той же сессии по порядку.
 */
class DevRunner extends EventEmitter {
  constructor() {
    super();
    this.runs = new Map();
    this.procs = new Map();
    this.permWaiters = new Map(); // id запроса разрешения → resolve ответа MCP-серверу
    // запросы разрешений от агентов (claude -p не умеет спросить сам) — в чат запуска
    this.brokerReady = startBroker((ask) => this.askPermission(ask)).catch((e) => { console.error('permission broker:', e); return null; });
    // запуски одной задачи (план, линии, саморевью, сессии Claude Code) сводятся в один чат — см. mergeTaskRuns
    const saved = store.getState('runs', []);
    const runs = mergeTaskRuns(saved, MAX_LOG);
    if (runs.length !== saved.length) {
      try { fs.writeFileSync(path.join(app.getPath('userData'), 'runs.before-merge.json'), JSON.stringify(saved)); } catch { /* копия не критична */ }
    }
    for (const r of runs) {
      if (ACTIVE.includes(r.status) || r.status === 'queued') r.status = 'interrupted';
      // саморевью прервалось на полпути — чат задачи снова продолжает её сессию
      if (r.heldSession) { Object.assign(r, r.heldSession); r.heldSession = null; }
      r.queue = []; // очередь заданий после перезапуска не продолжаем
      if (r.task && r.planOpen === undefined) r.planOpen = r.kind === 'plan';
      if (r.task && !r.stages) r.stages = taskStages(r, r.log); // этапы чата для метки в списке
      // процесса, который ждал ответа, после перезапуска уже нет
      for (const a of r.permissionAsks || []) if (a.state === 'ask') a.state = 'expired';
      r.pending = null;
      // подключённые раньше сессии: контекст, стоимость и время берём из файла сессии, если их ещё нет
      if (r.imported?.file && !r.context && fs.existsSync(r.imported.file)) {
        try {
          const st = sessionStats(fs.readFileSync(r.imported.file, 'utf8'), ccSettings().autoCompactWindow);
          if (st.context) r.context = { ...st.context, tag: '', at: Date.now() };
          if (!r.costUsd) r.costUsd = st.costUsd;
          if (!r.agentMs) r.agentMs = st.agentMs;
        } catch { /* не критично */ }
      }
      this.runs.set(r.id, r);
    }
    if (runs.length !== saved.length) store.setState('runs', this.list());
  }

  list() { return [...this.runs.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)); }
  get(id) { return this.runs.get(id); }
  activeCount() { return [...this.runs.values()].filter((r) => ACTIVE.includes(r.status)).length; }

  /** Сколько секунд агент работал по задаче (для блока «Время»). */
  agentSecondsByKey() {
    const out = {};
    for (const r of this.runs.values()) out[r.key] = (out[r.key] || 0) + Math.round((r.agentMs || 0) / 1000);
    return out;
  }

  touch(r) {
    r.updatedAt = Date.now();
    this.emit('update', this.summary(r));
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => store.setState('runs', this.list()), 1000);
  }

  /** Без полного лога — для списков. */
  summary(r) {
    const { log, queue, heldSession, ...rest } = r;
    return { ...rest, queue: (queue || []).map((q) => ({ kind: q.job.kind, note: q.note })), logSize: log.length };
  }

  log(r, entry) {
    r.log.push({ t: Date.now(), ...entry });
    if (r.log.length > MAX_LOG) r.log.splice(0, r.log.length - MAX_LOG);
    if (entry.kind === 'text' || entry.kind === 'result') r.lastText = entry.text.slice(0, 400);
    this.touch(r);
  }

  /** Папка с папками задач: worktreesDir из настроек, без него — данные приложения. */
  tasksRoot() { return store.getSettings().dev.worktreesDir || path.join(app.getPath('userData'), 'tasks'); }
  /** Своя папка задачи (у подключённой сессии cwd чужой — worktree кладём сюда). */
  homeOf(r) { return r.home || path.join(this.tasksRoot(), r.key); }
  lineRoot(r, line) { return path.join(this.homeOf(r), line); }
  planRoot(r) { return path.join(this.homeOf(r), 'plan'); }

  /** Единственный запуск задачи (id = KEY): один чат и одна сессия Claude на всё, кроме ревью MR коллег. */
  taskRun(key, summary) {
    let r = this.runs.get(key);
    if (!r) {
      const home = path.join(this.tasksRoot(), key);
      r = { id: key, key, task: true, self: true, line: '', lines: [], summary: summary || '', home, dir: home, repos: [], log: [], queue: [], createdAt: Date.now(), status: 'idle', agentMs: 0, costUsd: 0 };
      this.runs.set(key, r);
    }
    if (summary) r.summary = summary;
    r.queue ||= [];
    r.lines ||= [];
    r.repos ||= [];
    return r;
  }

  /** Линия, в которой сейчас идёт работа задачи (hq/dev), — в список линий запуска. */
  useLine(r, line) {
    if (!line) return;
    r.line = line;
    r.lines ||= [];
    if (!r.lines.includes(line)) r.lines.push(line);
  }

  /** Новое задание запуску; если агент занят — в очередь задачи (сообщение в чат и публикация замечаний не ждут). */
  enqueue(r, job, note) {
    if (ACTIVE.includes(r.status) || r.status === 'queued') {
      if (job.kind === 'message' && r.replyAt) return this.handoff(r, job, note);
      if (!r.task || ['message', 'publish'].includes(job.kind)) throw new Error(`По ${r.key} агент уже занят (${runJobLabel(r)}) — дождитесь окончания или остановите`);
      (r.queue ||= []).push({ job, note });
      this.log(r, { kind: 'user', text: `${note}\n(в очереди: начну в этом же чате, когда закончится текущая работа)` });
      return this.summary(r);
    }
    return this.startJob(r, job, note);
  }

  /**
   * Итог уже есть, а процесс Claude ждёт фоновую команду (бывает, зависшую): сообщение человека важнее —
   * завершаем процесс вместе с командой и продолжаем ту же сессию. Сообщение идёт первым в очереди.
   */
  handoff(r, job, note) {
    // обычно процесс сам выходит сразу после итога — даём ему дописать файл сессии
    const wait = Math.max(0, r.replyAt + EXIT_GRACE_MS - Date.now());
    r.replyAt = null; // второе сообщение подождёт ответа на это
    (r.queue ||= []).unshift({ job, note, handoff: true });
    const procs = [...(this.procs.get(r.id) || [])];
    setTimeout(() => {
      const alive = procs.filter((c) => this.procs.get(r.id)?.has(c));
      if (!alive.length) return;
      this.log(r, { kind: 'info', text: 'Claude уже ответил, но ждал фоновую команду — останавливаю её и отправляю сообщение' });
      alive.forEach(killTree);
    }, wait);
    this.touch(r);
    return this.summary(r);
  }

  startJob(r, job, note, fromQueue = false) {
    r.pending = job;
    r.replyAt = null;
    // ответы в чате, пока план не перешёл в разработку, — уточнение плана (инструменты чтения, план в Jira)
    if (job.kind === 'plan') r.planOpen = true;
    else if (['task', 'conflict', 'threads', 'reviewfix'].includes(job.kind)) r.planOpen = false;
    r.kind = job.kind === 'message' && r.planOpen ? 'plan' : job.kind;
    if (r.task) r.stages = withStage(r.stages, stageOfJob(r.kind));
    r.mrLinks = mrLinksOf(job, r.mrLinks); // для кнопки «Открыть MR» в шапке запуска
    // MR, которые ревьюит это задание: по ним другой чат не запустит второе ревью того же MR
    r.reviewUrls = job.kind === 'review' ? job.mrs.map((m) => m.url)
      : job.kind === 'publish' ? (r.findingAsks || []).filter((a) => a.ref === job.ref).map((a) => a.url) : [];
    r.status = 'queued';
    r.error = null;
    r.authError = false;
    r.stopRequested = false;
    r.needsAnswer = false; // ответ или новое задание снимают «ждёт ответа»
    r.questions = [];
    if (job.kind === 'review') { r.approvalAsks = []; r.findingAsks = []; }
    if (job.kind === 'plan') { this.rememberPlanComment(r); r.planAsk = null; }
    r.report = '';
    r.planTexts = []; // все ответы Claude за это задание: план мог быть не в последнем
    this.log(r, fromQueue ? { kind: 'info', text: `Из очереди: ${note}` } : { kind: 'user', text: note });
    this.pump();
    return this.summary(r);
  }

  /**
   * Новая разработка задачи: по линии (hq/dev) на каждую выбранную, в выбранных репозиториях.
   * opts.model — модель, выбранная анализом; opts.answers — ответы разработчика на вопросы анализа;
   * opts.plan — план задачи из findPlan (кнопка «В разработку» без него не запускает).
   */
  startTask(key, lines, repoNames, summary, opts = {}) {
    const r = this.taskRun(key, summary);
    if (opts.model !== undefined) r.model = opts.model || '';
    const plan = opts.plan?.ok ? { text: opts.plan.text, source: opts.plan.source, at: opts.plan.at } : null;
    // все линии — в одном чате и одной сессии: первая сразу, остальные следом из очереди
    let res = null;
    for (const line of lines) {
      res = this.enqueue(r, { kind: 'task', line, repoNames, model: opts.model, answers: opts.answers || '', plan },
        `Разработка задачи (${line}): ${repoNames.join(', ')}${opts.model ? ` · модель ${opts.model}` : ''}${plan ? ` · по плану ${plan.source === 'jira' ? 'из Jira' : 'из чата задачи'}` : ''}`);
    }
    return res ? [res] : [];
  }

  /**
   * План задачи (любой, в том числе без кода): агент читает задачу, вики и код и выводит план; без вопросов
   * ThreadWork публикует его комментарием в Jira (сам агент в Jira не пишет). Идёт в чате задачи (запуск `<KEY>`), код линии — в папке KEY/plan, только чтение.
   */
  startPlan(key, summary, line) {
    const r = this.taskRun(key, summary);
    const project = projectForIssue(store.getSettings().projects, key);
    const lines = project?.lines?.length ? project.lines : [];
    // план всегда по коду линии (origin/hq или origin/dev), а не по тому, что открыто в клоне
    const planLine = lines.includes(line) ? line : (lines[0] || null);
    return this.enqueue(r, { kind: 'plan', planLine }, `Составить план задачи${planLine ? ` по линии ${planLine}` : ''}`);
  }

  /** Кто и почему переоткрыл задачу (reopenInfo) или null; ошибка истории Jira — запись в чат, комментарии агент всё равно видит. */
  async reopenOf(key, issue, r) {
    try { return reopenInfo(issue, await jira.changelog(key)); }
    catch (e) { if (r) this.log(r, { kind: 'error', text: `Jira: не удалось прочитать историю ${key} — ${e.message}` }); return null; }
  }

  /**
   * Предложение линии (hq/dev) для плана и разработки и ветки, которые получатся:
   * { lines, line, reason, branches: { [линия]: [{ repo, branch, base, merged }] }, reopen, warning }.
   */
  async suggestLine(key, forDev = false) {
    const project = projectForIssue(store.getSettings().projects, key);
    const lines = project?.lines || [];
    if (!lines.length) return { lines: [], line: null, reason: '' };
    const issue = await jira.getIssue(key);
    const branches = {};
    const rounds = {};
    let warning = '';
    await Promise.all(lines.flatMap((line) => (project.repos || []).map(async (repo) => {
      const entry = { repo: repo.name, branch: branchName(project.branchTemplate, key, line), base: repo.bases?.[line] || line, merged: null };
      (branches[line] ||= []).push(entry);
      try {
        const { branch, merged } = await freeTaskBranch(entry.branch, (b) => this.mrsOfBranch(repo, b));
        entry.branch = branch;
        if (merged) {
          entry.merged = { ref: `${repo.name}!${merged.iid}`, url: merged.web_url, branch: merged.branch, mergedAt: merged.merged_at };
          (rounds[line] ||= []).push(entry.merged);
        }
      } catch (e) { warning = `Не удалось проверить MR задачи в GitLab: ${e.message}`; }
    })));
    const run = this.runs.get(key);
    const plan = forDev && run?.planLine && run.planAsk?.text ? { line: run.planLine, at: run.planAsk.at || 0 } : null;
    return { lines, ...suggestDevLine({ issue, lines, rounds, plan }), branches, reopen: await this.reopenOf(key, issue), warning };
  }

  /**
   * План задачи для разработки: из чата задачи `KEY` или из комментария ThreadWork в Jira (что свежее).
   * issue — уже загруженная задача (иначе загружается). → pickTaskPlan + message, если плана нет.
   */
  async findPlan(key, issue) {
    const run = this.runs.get(key) || null;
    let jiraPlan = null;
    try {
      const full = issue || await jira.getIssue(key);
      jiraPlan = findJiraPlan(full.fields?.comment?.comments);
    } catch (e) {
      if (!run?.planAsk) throw new Error(`Не удалось прочитать комментарии ${key} в Jira, чтобы найти план: ${e.message}`);
    }
    const p = pickTaskPlan(run, jiraPlan);
    return p.ok ? { ...p, planRunId: run?.id || null } : { ...p, message: PLAN_BLOCK[p.reason], planRunId: run?.id || null };
  }

  /** Опубликовать план комментарием в Jira (yes) или отказаться (no). */
  /** Опубликованный раньше комментарий с планом — чтобы новый план мог его заменить, а не добавить второй. */
  rememberPlanComment(r) {
    if (r.planAsk?.state === 'published' && r.planAsk.commentId) r.planComment = { id: r.planAsk.commentId, url: r.planAsk.url || '' };
  }

  /**
   * yes=false — не публиковать. mode 'replace' — заменить текст прошлого комментария ThreadWork с планом
   * (ask.replaceId), иначе — новый комментарий. Прошлый комментарий удалён в Jira — пишем новый.
   */
  async publishPlan(id, yes, mode) {
    const r = this.runs.get(id);
    const ask = r?.planAsk;
    if (!ask || ask.state !== 'ask') throw new Error('План для публикации не найден');
    if (!yes) {
      ask.state = 'declined';
      // во время работы агента — не сообщением: иначе в чате собьётся отсчёт идущего хода
      this.log(r, { kind: ACTIVE.includes(r.status) ? 'info' : 'user', text: 'План в Jira не публикую' });
      return ask;
    }
    const body = `${markdownToJiraWiki(ask.text)}\n\n----\n${PLAN_SIGNATURE}`;
    let res = null, replaced = false;
    if (mode === 'replace' && ask.replaceId) {
      try {
        res = await jira.updateComment(r.key, ask.replaceId, body);
        replaced = true;
      } catch (e) {
        if (!/Jira (403|404)/.test(e.message)) throw e; // удалён или чужой (план коллеги)
        this.log(r, { kind: 'info', text: 'Jira: прошлый комментарий с планом не изменить (удалён или не твой) — публикую новым' });
      }
    }
    if (!replaced) res = await jira.addComment(r.key, body);
    const cid = res?.id || (replaced ? ask.replaceId : null);
    const base = String(store.getSettings().jira?.baseUrl || '').replace(/\/+$/, '');
    ask.state = 'published';
    ask.publishedAt = Date.now();
    ask.commentId = cid;
    ask.replaced = replaced;
    ask.url = base ? `${base}/browse/${r.key}${cid ? `?focusedCommentId=${cid}` : ''}` : '';
    r.planComment = cid ? { id: cid, url: ask.url } : r.planComment;
    this.log(r, { kind: 'info', text: replaced ? `Jira: план в комментарии к ${r.key} заменён` : `Jira: план опубликован комментарием к ${r.key}` });
    return ask;
  }

  /** После запуска плана: план есть и вопросов нет → ждём подтверждения человека кнопкой в чате; сам не публикуем. */
  async handlePlan(r) {
    const text = lastTaskPlan([...(r.planTexts || []), r.report]);
    r.planTexts = []; // в runs.json не храним
    if (!text) {
      if (!r.needsAnswer) this.log(r, { kind: 'error', text: `Claude не вывел план между ${TASK_PLAN_START} и ${TASK_PLAN_END} — попроси в чате вывести его целиком` });
      return;
    }
    this.rememberPlanComment(r); // план уточнили ответом в том же чате — прошлый опубликованный тоже заменяем
    let replaceId = r.planComment?.id || null;
    if (!replaceId) {
      // запуск новый (старый удалён, план публиковали с другого компьютера) — ищем комментарий ThreadWork в Jira
      try { replaceId = findJiraPlan((await jira.getIssue(r.key)).fields?.comment?.comments || [])?.id || null; } catch { /* без замены */ }
    }
    r.planAsk = { text, state: r.needsAnswer ? 'draft' : 'ask', at: Date.now(), replaceId };
  }

  /**
   * Папка и код сессии плана. Код — не рабочая копия клона (там может быть открыта любая ветка), а свежий
   * origin/<база линии> в отдельном detached worktree <папка плана>/<репозиторий>; клон и его ветки не трогаются.
   * line — линия hq/dev; без линии (проект без линий) — клон как есть.
   */
  async planWorkspace(r, project, line, root) {
    fs.mkdirSync(root, { recursive: true });
    const repos = [];
    for (const repo of project.repos || []) {
      let repoPath;
      try { repoPath = await this.resolveRepoPath(repo); } catch { continue; /* клона нет — план без этого репозитория */ }
      if (repos.some((x) => path.resolve(x.repoPath) === path.resolve(repoPath))) continue;
      const base = line ? (repo.bases?.[line] || line) : null;
      if (!base) { repos.push({ name: repo.name, path: repoPath, repoPath }); continue; }
      const wt = path.join(root, repo.name);
      try {
        this.log(r, { kind: 'info', text: `${repo.name}: git fetch origin ${base}` });
        await git(repoPath, ['fetch', 'origin', base]);
        if (fs.existsSync(path.join(wt, '.git'))) {
          await git(wt, ['checkout', '--detach', '--force', `origin/${base}`]);
          await git(wt, ['clean', '-fdq']).catch(() => {});
        } else {
          await git(repoPath, ['worktree', 'prune']).catch(() => {});
          await git(repoPath, ['worktree', 'add', '--detach', '--force', wt, `origin/${base}`]);
        }
        const sha = (await git(wt, ['rev-parse', '--short', 'HEAD']).catch(() => '')).trim();
        repos.push({ name: repo.name, path: wt, repoPath, base, sha, worktree: true });
      } catch (e) {
        this.log(r, { kind: 'error', text: `${repo.name}: не удалось открыть origin/${base} (${e.message.split('\n')[0]}) — план без этого репозитория` });
      }
    }
    return repos;
  }

  /** Разрешить конфликт MR с целевой веткой. mr: { key, ref, projectPath, source_branch, target_branch } */
  /**
   * Запуск задачи для работы по MR (конфликт, замечания): если к задаче подключена сессия Claude Code —
   * продолжаем её (там весь контекст), иначе обычный запуск key@line.
   */
  runFor(key, summary) { return this.taskRun(key, summary); }

  async resolveConflict(mr) {
    const { project, repo } = await this.repoForMr(mr);
    const line = this.lineFor(repo, mr);
    return this.enqueue(this.runFor(mr.key, mr.summary), { kind: 'conflict', line, mr, repoName: repo.name, repo, project },
      `Разрешить конфликт ${mr.ref} с ${mr.target_branch}`);
  }

  /** Исправить замечания по MR. threads — выбранные треды (обычно от Duo). */
  async fixThreads(mr, threads, conflict = false) {
    const { repo } = await this.repoForMr(mr);
    const line = this.lineFor(repo, mr);
    return this.enqueue(this.runFor(mr.key, mr.summary), { kind: 'threads', line, mr, threads, repoName: repo.name, repo, conflict: !!conflict },
      `Исправить ${threads.length} замечани${threads.length === 1 ? 'е' : 'й'}${conflict ? ` и конфликт с ${mr.target_branch}` : ''} в ${mr.ref}`);
  }

  /** Ревью всех MR задачи командой /mr-review с публикацией замечаний. mrs: [{ key, ref, url, projectPath, ... }] */
  startReview(key, summary, allMrs, model, self = false, effort = '') {
    // у MR нескольких задач ревью одно: идущее или ждущее решения в другом чате не дублируем
    const { todo: mrs, shared } = splitSharedReviews(allMrs, [...this.runs.values()], self ? key : `review:${key}`);
    const sharedNote = shared.map((s) => `${s.ref} — ${s.why === 'running' ? 'ревью уже идёт' : 'ревью этого коммита ждёт твоего решения'} в чате ${s.key}`).join('; ');
    if (shared.length && !mrs.length) {
      const other = this.runs.get(shared[0].id);
      this.log(other, { kind: 'info', text: `Запрошено ревью из ${key}, второе не запускаю: ${sharedNote}` });
      return this.summary(other); // интерфейс откроет этот чат
    }
    const start = (run, job, note) => {
      const res = this.enqueue(run, job, note);
      if (shared.length) this.log(run, { kind: 'info', text: `Не запускаю повторно: ${sharedNote}` });
      return res;
    };
    // саморевью — в чате задачи (процессы ревью идут параллельными подсессиями в клонах, их вывод — сюда же)
    if (self) {
      const t = this.taskRun(key, summary);
      t.reviewEffort = effort || '';
      return start(t, { kind: 'review', mrs, model: model || '' },
        `Саморевью (параллельно): ${mrs.map((m) => m.ref).join(', ')} · модель: ${model || 'по умолчанию Claude Code'} · усилие: ${effort || 'по умолчанию Claude Code'}`);
    }
    const id = `review:${key}`;
    let r = this.runs.get(id);
    if (!r) {
      r = { id, key, line: 'review', kind: 'review', summary: summary || '', dir: null, repos: [], log: [], createdAt: Date.now(), status: 'idle', agentMs: 0, costUsd: 0 };
      this.runs.set(id, r);
    }
    if (summary) r.summary = summary;
    r.self = !!self;
    r.effort = effort || '';
    return start(r, { kind: 'review', mrs, model: model || '' },
      `${self ? 'Саморевью' : 'Ревью'} (параллельно): ${mrs.map((m) => m.ref).join(', ')} · модель: ${model || 'по умолчанию Claude Code'} · усилие: ${effort || 'по умолчанию Claude Code'}`);
  }

  /** Корень локального клона, из которого /mr-review может ревьюить MR (сам проект или его сабмодуль). */
  async reviewRoot(mr) {
    const project = projectForIssue(store.getSettings().projects, mr.key);
    const target = normalizeRepoUrl(mr.projectPath);
    const paths = [...new Set((project?.repos || []).map((x) => x.path).filter((p) => p && fs.existsSync(p)))];
    for (const p of paths) {
      const origin = normalizeRepoUrl(await git(p, ['remote', 'get-url', 'origin']).catch(() => ''));
      if (origin === target) return p;
      let gm = '';
      try { gm = fs.readFileSync(path.join(p, '.gitmodules'), 'utf8'); } catch { /* нет сабмодулей */ }
      if (submoduleProjects(gm, origin).includes(target)) return p;
    }
    return null;
  }

  /** Клон репозитория в папке с проектами (вложенность до 2 уровней), у которого origin = projectPath. */
  async findClone(projectPath) {
    const base = store.getSettings().review.reposDir;
    if (!base || !fs.existsSync(base)) return null;
    const target = normalizeRepoUrl(projectPath);
    const dirs = [];
    const listDirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => path.join(p, d.name)); } catch { return []; } };
    for (const d1 of listDirs(base)) {
      if (fs.existsSync(path.join(d1, '.git'))) dirs.push(d1);
      else for (const d2 of listDirs(d1)) if (fs.existsSync(path.join(d2, '.git'))) dirs.push(d2);
    }
    for (const d of dirs) {
      const origin = normalizeRepoUrl(await git(d, ['remote', 'get-url', 'origin']).catch(() => ''));
      if (origin === target) return d;
    }
    return null;
  }

  /** Репозиторий с командой /mr-review (её текст и контекст-файлы HQ берутся оттуда для чужих репозиториев). */
  commandSource() {
    const paths = store.getSettings().projects.flatMap((p) => p.repos.map((r) => r.path)).filter(Boolean);
    return paths.find((p) => fs.existsSync(path.join(p, '.claude', 'commands', 'mr-review.md'))) || null;
  }

  /** Где и как ревьюить MR: { cwd, inline, how, cleanup? } */
  async reviewTarget(r, mr) {
    const root = await this.reviewRoot(mr);
    if (root) return { cwd: root, inline: false, how: `клон проекта ${root}` };
    const found = await this.findClone(mr.projectPath);
    if (found) return { cwd: found, inline: !fs.existsSync(path.join(found, '.claude', 'commands', 'mr-review.md')), how: `найден клон ${found}` };

    const { host } = store.getSettings().gitlab;
    // своя папка на каждый MR: параллельные ревью двух MR одного репозитория не должны делить клон
    const dir = path.join(store.getSettings().dev.worktreesDir, '_review-clones', `${mr.projectPath}__${mr.ref}`.replace(/[^\w.-]+/g, '_'));
    rmForce(dir);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    this.log(r, { kind: 'info', text: `${mr.ref}: клона ${mr.projectPath} нет — клонирую во временную папку` });
    await run('git', ['clone', '--quiet', `https://${host}/${mr.projectPath}.git`, dir]);
    return { cwd: dir, inline: true, how: `временный клон ${dir}`, cleanup: () => rmForce(dir) };
  }

  /**
   * Файлы ревью из актуальных веток на сервере, а не из ветки, открытой в локальном клоне:
   * команда /mr-review и контекст проектов — из основной ветки (origin/HEAD, у hq/hq это hq);
   * правила ревью — из ветки, куда вливается MR (если ревью идёт в клоне репозитория MR), иначе из основной.
   * Рабочая папка не меняется: только git fetch и git show.
   */
  /**
   * Мои нерешённые треды в MR (свежие, прямо из GitLab), стоит ли мой апрув и почему апрув предлагать нельзя
   * (reasons: открытые треды, critical/major в Summary или в отчёте агента report, вердикт «нужны изменения»).
   */
  async myReviewState(mr, report = '') {
    const me = (await gitlab.me()).username;
    const base = `projects/${encodeURIComponent(mr.projectPath)}/merge_requests/${mr.iid}`;
    const [disc, appr] = await Promise.all([gitlab.api(`${base}/discussions?per_page=100`), gitlab.api(`${base}/approvals`)]);
    // раунд ревью = моя заметка «mr-review Summary»; после двух раундов новые замечания идут мне на решение
    const rounds = (disc || []).flatMap((d) => d.notes || [])
      .filter((n) => !n.system && n.author?.username === me && /^mr-review\s+summary/i.test(String(n.body || '').trim())).length;
    const { open, reasons } = approvalBlockers({ discussions: disc || [], me, report });
    return {
      open, reasons,
      approvedByMe: (appr?.approved_by || []).some((a) => a.user?.username === me),
      rounds,
    };
  }

  /** Ответ на вопрос «ставить апрув?»: yes — POST approve в GitLab, только по кнопке пользователя. */
  async answerApproval(id, ref, yes) {
    const r = this.runs.get(id);
    const ask = r?.approvalAsks?.find((a) => a.ref === ref);
    if (!ask) throw new Error('Вопрос об апруве не найден');
    if (yes) {
      const base = `projects/${encodeURIComponent(ask.projectPath)}/merge_requests/${ask.iid}`;
      let already = false;
      try {
        await gitlab.api(`${base}/approve`, { method: 'POST' });
      } catch (e) {
        // повторный апрув GitLab отклоняет с 401: мой апрув уже стоит — значит, всё сделано
        const [me, appr] = await Promise.all([gitlab.me(), gitlab.api(`${base}/approvals`)]).catch(() => []);
        already = !!me && (appr?.approved_by || []).some((a) => a.user?.username === me.username);
        if (!already) throw e;
      }
      ask.state = 'approved';
      this.log(r, { kind: 'user', text: already ? `Апрув уже стоит: ${ref}` : `Апрув поставлен: ${ref}` });
      this.closeApprovalAsks(ask.url, 'approved', `Апрув на ${ref} поставлен в чате ${r.key} — вопрос закрыт`);
    } else {
      ask.state = 'declined';
      this.log(r, { kind: 'user', text: `Апрув не ставлю: ${ref}` });
      this.pickReviewSession(r, ref);
      this.closeApprovalAsks(ask.url, 'declined', `Апрув на ${ref} решено не ставить (чат ${r.key}) — вопрос закрыт`);
    }
    this.touch(r);
    return ask;
  }

  /** Вопрос об апруве MR один на все чаты: ответили в одном (или апрув стоит в GitLab) — закрыть в остальных. */
  closeApprovalAsks(url, state, text) {
    let n = 0;
    for (const r of this.runs.values()) {
      const asks = (r.approvalAsks || []).filter((a) => a.state === 'ask' && a.url === url);
      if (!asks.length) continue;
      for (const a of asks) a.state = state;
      n += asks.length;
      this.log(r, { kind: 'info', text });
    }
    return n;
  }

  /**
   * Чат ревью продолжает сессию выбранного MR. При ревью нескольких MR сессий несколько, и без выбора
   * поле ввода было мёртвым («Сессии ещё нет»): после «Нет» на апрув сказать Claude, что не так, было некуда.
   */
  pickReviewSession(r, ref) {
    if (r.task) return false; // чат задачи продолжает только её сессию
    const s = (r.reviewSessions || []).find((x) => x.ref === ref);
    if (!s?.sessionId) return false;
    r.sessionId = s.sessionId;
    r.cwd = s.cwd;
    r.chatRef = ref;
    this.touch(r);
    return true;
  }

  /** Выбор MR для чата ревью (кнопкой над полем ввода). */
  selectReviewSession(id, ref) {
    const r = this.runs.get(id);
    if (!r) throw new Error('Запуск не найден');
    if (ACTIVE.includes(r.status) || r.status === 'queued') throw new Error('Ревью ещё идёт — дождись окончания');
    if (!this.pickReviewSession(r, ref)) throw new Error(`Сессии ревью ${ref} нет`);
    return this.summary(r);
  }

  async reviewAssets(r, mr, target) {
    const src = this.commandSource();
    if (!src) throw new Error('Не найдена команда /mr-review: ни в одном репозитории из Настройки → Проекты нет .claude/commands/mr-review.md');
    const defRef = (await git(src, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => 'origin/hq')).trim();
    const defBranch = defRef.replace(/^origin\//, '');
    await git(src, ['fetch', '--quiet', 'origin', defBranch]);
    const show = (cwd, ref, file) => git(cwd, ['show', `${ref}:${file}`]).catch(() => null);
    const sha = (await git(src, ['rev-parse', '--short', defRef]).catch(() => '')).trim();

    const cmd = await show(src, defRef, '.claude/commands/mr-review.md');
    if (!cmd) throw new Error(`На ${defRef} нет .claude/commands/mr-review.md`);
    const ctx = await show(src, defRef, '.claude/mr-review/projects-and-responsibilities.md');

    const RULES = '.gitlab/duo/mr-review-instructions.yaml';
    let rules = null;
    let rulesFrom = '';
    const cwdOrigin = normalizeRepoUrl(await git(target.cwd, ['remote', 'get-url', 'origin']).catch(() => ''));
    if (cwdOrigin === normalizeRepoUrl(mr.projectPath)) {
      await git(target.cwd, ['fetch', '--quiet', 'origin', mr.target_branch]).catch(() => {});
      rules = await show(target.cwd, `origin/${mr.target_branch}`, RULES);
      if (rules) rulesFrom = `${mr.projectPath} → origin/${mr.target_branch}`;
    }
    if (!rules) {
      // сабмодуль или репозиторий без своих правил — правила основного проекта, как велит команда
      rules = await show(src, defRef, RULES);
      if (rules) rulesFrom = `hq/hq → ${defRef}`;
    }

    const dir = path.join(app.getPath('userData'), 'review-assets', `${r.id}__${mr.ref}`.replace(/[^\w.-]+/g, '_'));
    rmForce(dir);
    fs.mkdirSync(dir, { recursive: true });
    const ctxPath = path.join(dir, 'projects-and-responsibilities.md');
    const rulesPath = path.join(dir, 'mr-review-instructions.yaml');
    if (ctx) fs.writeFileSync(ctxPath, ctx);
    if (rules) fs.writeFileSync(rulesPath, rules);
    const fwd = (p) => p.replace(/\\/g, '/');

    const body = cmd.replace(/^---[\s\S]*?\n---\s*\n/, '').replace(/\$ARGUMENTS/g, mr.url);
    // повторный раунд: мои прежние нерешённые замечания — проверить, резолвить или дописать
    let recheck = '';
    let recheckCount = 0;
    let rounds = 0;
    if (mr.iid) {
      try {
        const st = await this.myReviewState(mr);
        recheckCount = st.open.length;
        rounds = st.rounds;
        recheck = prompts.recheckSection({ mr, threads: st.open, host: store.getSettings().gitlab.host });
      } catch (e) { this.log(r, { kind: 'error', text: `[${mr.ref}] не удалось загрузить прежние замечания: ${e.message}` }); }
    }
    // новые замечания — мне на решение, а не сразу в GitLab: после двух моих раундов у коллеги или всегда (галочка в настройках)
    const askFindings = !!store.getSettings().review?.askFindings;
    const askMode = reviewAskMode({ self: r.self, rounds, askFindings });
    // папка для worktree ревью из настроек; пусто — как велит /mr-review (.claude/worktrees в клоне)
    const worktree = reviewWorktreePath(store.getSettings().review?.worktreesDir, mr);
    if (worktree) fs.mkdirSync(path.dirname(worktree), { recursive: true });
    const prompt = [
      `Run the review procedure below. It is the /mr-review command taken from ${defRef}${sha ? ` (${sha})` : ''}, given inline so that it does not depend on the branch checked out in the local clone.`,
      'Use these files instead of the local copies the procedure names — never read those from the local working tree:',
      ctx ? `- step 4, project context: \`${fwd(ctxPath)}\`` : '- step 4: the project context file is not available — note that in the review and continue.',
      rules ? `- step 5, custom review rules (from ${rulesFrom}): \`${fwd(rulesPath)}\`` : '- step 5: no custom review rules file exists — note that in the review and continue.',
      '',
      mr.iid ? `Round numbering: this is review round ${rounds + 1} of THIS reviewer on this MR (ThreadWork counts only this reviewer's own "mr-review Summary" notes; other reviewers and bots do not count). If the Summary note mentions a round, write exactly "round ${rounds + 1}".` : '',
      recheck,
      prompts.reviewWorktreeSection(worktree),
      prompts.REVIEW_NOTES,
      body,
    ].join('\n');
    return {
      prompt, dir, askMode, rounds, worktree,
      info: `команда и контекст: ${defRef}${sha ? ` ${sha}` : ''}; правила: ${rulesFrom || 'нет'}${recheckCount ? `; перепроверка прежних замечаний: ${recheckCount}` : ''}`
        + `${worktree ? `; worktree ревью: ${worktree}` : ''}`
        + `${askMode ? `; раунд ${rounds + 1} — новые замечания пришлю на решение, без публикации${askFindings && rounds < 2 ? ' (так в настройках)' : ''}` : ''}`,
    };
  }

  /**
   * Исправить замечания ревьюеров по всем MR задачи и ответить в тредах GitLab.
   * Идёт в том же чате и той же сессии Claude, что и вся задача: одно задание на все линии (hq/dev).
   * items: [{ mr: { key, ref, iid, projectId, projectPath, source_branch, target_branch, url }, threads: [...] }]
   */
  async fixReview(key, summary, items) {
    const byLine = new Map();
    const skipped = [];
    const found = [];
    for (const it of items) {
      try { found.push({ it, repo: (await this.repoForMr(it.mr)).repo }); } catch (e) { skipped.push(`${it.mr.ref}: ${e.message}`); }
    }
    // MR сабмодуля (fd.fiserv.client) идёт в тот же запуск, что и MR основного репозитория задачи
    const mainLine = found.filter((x) => !x.repo.submoduleOf && !x.repo.foundClone).map((x) => lineForTarget(x.repo, x.it.mr.target_branch))[0];
    const list = [];
    for (const { it, repo } of found) {
      const line = repo.submoduleOf ? (mainLine || this.lineFor(repo, it.mr)) : lineForTarget(repo, it.mr.target_branch);
      list.push({ ...it, line, repoName: repo.name, repo });
    }
    if (!list.length) throw new Error(skipped.join('\n') || 'Нет замечаний для исправления');
    const n = list.reduce((s, x) => s + x.threads.length, 0);
    const r = this.taskRun(key, summary);
    const cf = list.filter((x) => x.conflict).map((x) => x.mr.ref);
    const res = this.enqueue(r, { kind: 'reviewfix', items: list },
      `Исправь замечания ревьюеров (${n})${cf.length ? ` и конфликт (${cf.join(', ')})` : ''} в ${list.map((x) => x.mr.ref).join(', ')} и ответь в тредах GitLab`);
    if (skipped.length) this.log(r, { kind: 'error', text: `Пропущено: ${skipped.join('; ')}` });
    return [res];
  }

  /**
   * Моё решение по новым замечаниям раунда 3+: indices — какие публиковать (пусто — ни одного).
   * Продолжает ту же сессию ревью этого MR: публикует выбранное, Summary и merge gate.
   */
  decideFindings(id, ref, indices) {
    const r = this.runs.get(id);
    const ask = r?.findingAsks?.find((a) => a.ref === ref && a.state === 'ask');
    if (!ask) throw new Error('Вопрос по замечаниям не найден');
    if (!ask.sessionId) throw new Error('Сессия ревью не сохранилась — запусти ревью этого MR заново');
    const picked = (indices || []).filter((i) => ask.findings[i]);
    return this.enqueue(r, { kind: 'publish', ref, indices: picked },
      picked.length ? `Публикуем ${picked.length} из ${ask.findings.length} новых замечаний в ${ref}` : `Новые замечания в ${ref} не публикуем`);
  }

  /**
   * Подключить сессию Claude Code, начатую вне ThreadWork (терминал, приложение Claude, IDE):
   * она становится сессией чата задачи (одной на задачу); её история добавляется в чат, дальше переписка идёт отсюда.
   */
  attachSession(sessionId, key, title) {
    if (!/^[A-Z][A-Z0-9]+-\d+$/.test(String(key || ''))) throw new Error('Укажи ключ задачи, например NHQ-1234');
    for (const x of this.runs.values()) if (x.sessionId === sessionId) throw new Error(`Эта сессия уже подключена: ${x.key}`);
    const ccsessions = require('./ccsessions.cjs');
    const file = ccsessions.fileOf(sessionId);
    const text = fs.readFileSync(file, 'utf8');
    const meta = sessionMeta(text);
    if (!meta.cwd || !isUnder(meta.cwd, ccsessions.workRoots(store.getSettings()))) throw new Error('Сессия не из папки рабочего проекта');
    const r = this.taskRun(key, title || meta.title || '');
    if (ACTIVE.includes(r.status) || r.status === 'queued') throw new Error(`По ${key} агент сейчас работает — дождись окончания или останови`);
    const prev = r.sessionId;
    r.imported = { sessionId, file, at: Date.now(), branch: meta.gitBranch };
    if (r.task) r.stages = withStage(r.stages, 'разработка');
    r.sessionId = sessionId;
    r.cwd = meta.cwd;
    r.status = 'done';
    // история подключённой сессии — в тот же чат задачи, после прежней переписки
    if (r.log.length) r.log.push({ t: Date.now(), kind: 'info', text: '— подключённая сессия Claude Code —' });
    r.log.push(...sessionToLog(text, MAX_LOG - 1));
    if (r.log.length > MAX_LOG) r.log.splice(0, r.log.length - MAX_LOG);
    // сведения о сессии до подключения: контекст, стоимость, время агента
    const st = sessionStats(text, ccSettings().autoCompactWindow);
    r.context = st.context ? { ...st.context, tag: '', at: Date.now() } : null;
    r.costUsd = (r.costUsd || 0) + st.costUsd;
    r.agentMs = (r.agentMs || 0) + st.agentMs;
    r.imported.costBefore = st.costUsd;
    this.log(r, { kind: 'info', text: `Подключена сессия Claude Code ${sessionId} (${meta.cwd}${meta.gitBranch ? `, ветка ${meta.gitBranch}` : ''}). Дальше — пиши здесь; в старом окне её не продолжай.${prev && prev !== sessionId ? ` Прежняя сессия задачи (${prev}) больше не продолжается: весь чат задачи идёт в подключённой.` : ''}` });
    store.setState('runs', this.list());
    return this.summary(r);
  }

  /** Продолжить ту же сессию Claude с сообщением. */
  /**
   * Сообщение в сессию запуска. files — вложения из чата [{ name, data: Uint8Array }]: сохраняем в
   * %APPDATA%\ThreadWork\attachments\<запуск>\, агенту даём пути и доступ к папке (--add-dir).
   */
  continue(id, message, files = []) {
    const r = this.runs.get(id);
    if (!r) throw new Error('Запуск не найден');
    if (!r.sessionId) throw new Error('Нет сессии для продолжения — запустите разработку заново');
    const list = (files || []).filter((x) => x && x.data);
    if (!list.length) return this.enqueue(r, { kind: 'message', message }, message);
    if ((ACTIVE.includes(r.status) || r.status === 'queued') && !r.replyAt) throw new Error(`По ${r.key} агент уже занят (${runJobLabel(r)}) — дождитесь окончания или остановите`);
    if (list.length > MAX_ATTACH_COUNT) throw new Error(`Не больше ${MAX_ATTACH_COUNT} файлов за раз`);
    const big = list.find((x) => x.data.byteLength > MAX_ATTACH_BYTES);
    if (big) throw new Error(`Файл ${big.name} больше ${MAX_ATTACH_BYTES / 1024 / 1024} МБ`);
    const dir = attachDir(r);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    const names = list.map((x) => safeFileName(x.name, 'file'));
    const saved = list.map((x, i) => {
      const p = path.join(dir, `${stamp}-${i + 1}-${names[i]}`);
      fs.writeFileSync(p, Buffer.from(x.data));
      return p;
    });
    const note = [String(message || '').trim(), ...names.map((n) => `📎 ${n}`)].filter(Boolean).join('\n');
    return this.enqueue(r, { kind: 'message', message: withAttachments(message, saved), addDirs: [dir] }, note);
  }

  /**
   * Репозиторий MR: из настроек → сабмодуль описанного → клон в папке с проектами (как у ревью: hq/hqpd).
   * У найденного клона bases пустые: линия и база — целевая ветка самого MR.
   */
  async repoForMr(mr) {
    const project = projectForIssue(store.getSettings().projects, mr.key);
    let repo = project?.repos.find((x) => x.gitlab === mr.projectPath) || this.submoduleRepo(project, mr.projectPath);
    if (!repo) {
      const clone = await this.findClone(mr.projectPath);
      if (clone) repo = { name: mr.projectPath.split('/').pop(), gitlab: mr.projectPath, path: clone, bases: {}, testCommand: '', foundClone: true };
    }
    if (!repo) {
      const dir = store.getSettings().review.reposDir;
      throw new Error(`Репозиторий ${mr.projectPath} не описан в Настройки → Проекты (${mr.key.split('-')[0]}), его нет среди сабмодулей описанных репозиториев, и локальный клон не найден${dir ? ` в ${dir}` : ' (папка с проектами не указана)'}`);
    }
    return { project, repo };
  }

  /**
   * Репозиторий, которого нет в настройках, но он сабмодуль описанного (hq/clients/fd.fiserv.client в SalesCentral):
   * берём путь родителя — resolveRepoPath сам найдёт сабмодуль по .gitmodules. bases пустые: линию берём у задачи.
   */
  submoduleRepo(project, projectPath) {
    const target = normalizeRepoUrl(projectPath);
    for (const parent of project?.repos || []) {
      if (!parent.path) continue;
      let gm = '';
      try { gm = fs.readFileSync(path.join(parent.path, '.gitmodules'), 'utf8'); } catch { continue; }
      if (!submoduleProjects(gm, normalizeRepoUrl(parent.gitlab)).includes(target)) continue;
      return { name: projectPath.split('/').pop(), gitlab: projectPath, path: parent.path, bases: {}, testCommand: '', submoduleOf: parent.name };
    }
    return null;
  }

  /** Линия запуска для MR: по bases репозитория; у сабмодуля без bases — линия уже открытой разработки задачи. */
  lineFor(repo, mr) {
    if (repo.submoduleOf) {
      const run = this.runs.get(mr.key);
      if (run?.task && run.line) return run.line;
    }
    return lineForTarget(repo, mr.target_branch);
  }

  pump() {
    // без лимита: все поставленные запуски стартуют сразу, параллельно
    const queued = [...this.runs.values()].filter((r) => r.status === 'queued').sort((a, b) => a.updatedAt - b.updatedAt);
    for (const r of queued) {
      this.execute(r).catch((e) => {
        this.releaseSession(r);
        r.status = 'failed';
        r.error = e.message;
        r.finishedAt = Date.now();
        this.log(r, { kind: 'error', text: e.message });
        this.dropQueue(r, 'failed');
        this.emit('finished', this.summary(r));
        this.pump();
      });
    }
  }

  async execute(r) {
    const settings = store.getSettings();
    const job = r.pending;
    r.pending = null;
    r.status = 'preparing';
    r.startedAt = Date.now();
    // вид работы (для учёта времени Claude, инструментов и подписи в чате); ответ в чате плана — тоже план
    r.jobKind = r.kind || job.kind;
    if (job.line) this.useLine(r, job.line);
    this.touch(r);
    const project = projectForIssue(settings.projects, r.key);
    // плану и сообщениям проект не обязателен: задачу без кода можно спланировать и без описанных репозиториев
    if (!project && !['plan', 'message'].includes(job.kind)) throw new Error(`Проект ${r.key.split('-')[0]} не описан в Настройки → Проекты`);

    let prompt;
    let resume = !!r.sessionId;
    if (job.kind === 'task') {
      this.log(r, { kind: 'info', text: 'Загружаю задачу из Jira…' });
      const issue = await jira.getIssue(r.key);
      r.summary = issue.fields.summary;
      // старт разработки = задача «В работе» в Jira (из «Открыть» / «К выполнению»); ошибка не мешает разработке
      if (issue.fields.status?.statusCategory?.key === 'new' && !/review|merge|testing/i.test(issue.fields.status?.name || '')) {
        try {
          const t = await jira.moveToInProgress(r.key);
          this.log(r, { kind: 'info', text: t.moved ? `Jira: ${r.key} → «${t.to}»` : `Jira: перехода в «В работе» для ${r.key} нет — статус не менялся` });
        } catch (e) { this.log(r, { kind: 'error', text: `Jira: не удалось перевести в «В работе» — ${e.message}` }); }
      }
      const line = job.line || r.line;
      const branch = branchName(project.branchTemplate, r.key, line);
      const reopened = [];
      for (const name of job.repoNames) {
        const repo = project.repos.find((x) => x.name === name);
        if (!repo) continue;
        const base = repo.bases?.[line] || line;
        // MR прошлого раунда смержен (задача переоткрыта) → новая ветка от свежего origin, старую не продолжаем
        const free = await freeTaskBranch(branch, (b) => this.mrsOfBranch(repo, b));
        const old = free.merged ? await this.formerBranch(r, repo, free.merged, base) : null;
        if (old) this.log(r, { kind: 'info', text: `${repo.name}: ветка ${old.oldBranch} уже смержена (${old.url}) — новая ветка ${free.branch} от origin/${base}${old.extra.length ? `. В старой ветке остались коммиты не из MR: ${old.extra.length}` : ''}` });
        await this.ensureRepo(r, repo, { branch: free.branch, base, mode: 'task', line });
        if (old) reopened.push({ ...old, branch: free.branch });
      }
      // план: с кнопки он уже найден; запуск из анализа Open-задач берёт его, если есть
      let plan = job.plan || null;
      if (!plan) {
        const p = await this.findPlan(r.key, issue).catch(() => null);
        if (p?.ok) plan = { text: p.text, source: p.source, at: p.at };
      }
      if (plan) this.log(r, { kind: 'info', text: `План: ${plan.source === 'jira' ? 'комментарий ThreadWork в Jira' : 'из чата задачи'} — разведку и план Claude заново не составляет` });
      const skill = loadSkill();
      if (!skill) this.log(r, { kind: 'error', text: 'Skill threadwork-develop не найден — работаю по краткой инструкции' });
      const wiki = await this.wikiFor(settings);
      r.wikiDir = wiki?.dir || null; // папка вики открыта и продолжениям этой сессии (чат, замечания)
      if (wiki) this.log(r, { kind: 'info', text: `Вики: ${wiki.dir} — правила фреймворка и знания оттуда${wiki.email ? `; след задачи — коммит в main вики${wiki.push ? ' с пушем' : ' без пуша'}` : '; git user.email в вики не задан — только чтение'}` });
      prompt = prompts.taskPrompt({
        issue, line, repos: r.repos.filter((x) => job.repoNames.includes(x.name) && (x.line || line) === line), dev: settings.dev,
        skill, answers: job.answers, model: job.model, wiki, components: await this.componentsFor(r), plan, reopened, reopen: await this.reopenOf(r.key, issue, r),
      });
      // сессия задачи уже есть (план, другая линия, подключённая сессия) — продолжаем её: весь контекст в одном месте
    } else if (job.kind === 'conflict' || job.kind === 'threads') {
      const repo = job.repo || project.repos.find((x) => x.name === job.repoName);
      const ws = await this.ensureRepo(r, repo, { branch: job.mr.source_branch, base: job.mr.target_branch, mode: 'mr', line: job.line });
      prompt = job.kind === 'conflict'
        ? prompts.conflictPrompt({ key: r.key, mr: job.mr, repo: ws, summary: r.summary })
        : prompts.threadsPrompt({ key: r.key, mr: job.mr, repo: ws, threads: job.threads, conflict: job.conflict, host: settings.gitlab.host, me: await gitlab.me().then((u) => u.username).catch(() => ''), components: await this.componentsFor(r) });
    } else if (job.kind === 'plan') {
      this.log(r, { kind: 'info', text: 'Загружаю задачу из Jira…' });
      const issue = await jira.getIssue(r.key);
      r.summary = issue.fields.summary;
      r.planLine = job.planLine || null;
      r.planRepos = await this.planWorkspace(r, project || {}, r.planLine, this.planRoot(r));
      const wiki = await this.wikiFor(settings);
      r.wikiDir = wiki?.dir || null;
      this.log(r, { kind: 'info', text: `План: только чтение${r.planRepos.length ? ` — код ${r.planRepos.map((x) => x.base ? `${x.name} (origin/${x.base}${x.sha ? ` ${x.sha}` : ''})` : x.name).join(', ')}` : ', локальных клонов нет'}${wiki ? `, вики ${wiki.dir}` : ''}. В Jira план опубликует ThreadWork.` });
      // задача переоткрыта: план — только на то, что осталось после смерженного MR (GitLab недоступен — план без этого раздела)
      const reopened = [];
      if (project && r.planLine) {
        for (const p of r.planRepos.filter((x) => x.base)) {
          const repo = project.repos.find((x) => x.name === p.name);
          try {
            const { merged } = await freeTaskBranch(branchName(project.branchTemplate, r.key, r.planLine), (b) => this.mrsOfBranch(repo, b));
            if (merged) reopened.push({ name: p.name, url: merged.web_url, mergedAt: merged.merged_at, oldBranch: merged.branch });
          } catch (e) { this.log(r, { kind: 'error', text: `${p.name}: не удалось проверить смерженные MR задачи — ${e.message}` }); }
        }
      }
      prompt = prompts.planPrompt({ reopened, reopen: await this.reopenOf(r.key, issue, r), issue, repos: r.planRepos, line: r.planLine, wiki, extra: settings.dev.extraInstructions, start: TASK_PLAN_START, end: TASK_PLAN_END });
    } else if (job.kind === 'review' || job.kind === 'publish') {
      // саморевью в чате задачи: процессы ревью — свои сессии в клонах; сессию задачи возвращаем после них (finish)
      if (r.task) r.heldSession = { sessionId: r.sessionId, cwd: r.cwd, context: r.context };
      if (job.kind === 'review') await this.executeReview(r, job, settings.dev);
      else await this.executePublish(r, job, settings.dev);
      return;
    } else if (job.kind === 'reviewfix') {
      const ws = [];
      for (const it of job.items) {
        const repo = it.repo || project.repos.find((x) => x.name === it.repoName);
        if (it.line) this.useLine(r, it.line);
        const entry = await this.ensureRepo(r, repo, { branch: it.mr.source_branch, base: it.mr.target_branch, mode: 'mr', line: it.line });
        ws.push({ ...it, repo: repo.submoduleOf ? { ...entry, submoduleOf: repo.submoduleOf } : entry });
      }
      // мой логин — чтобы треды моего саморевью агент резолвил сам (ревьюер там я)
      const me = await gitlab.me().then((u) => u.username).catch(() => '');
      prompt = prompts.reviewFixPrompt({ key: r.key, items: ws, host: settings.gitlab.host, me, components: await this.componentsFor(r) });
    } else {
      prompt = job.message;
    }
    // вложения из чата лежат вне рабочей папки — открываем агенту доступ к ним
    let spawnOpts = job.addDirs?.length ? { addDirs: job.addDirs } : {};
    // план и ответы на его вопросы — инструменты чтения добавляются к разрешениям пользователя
    if (r.jobKind === 'plan') {
      spawnOpts = { ...spawnOpts, allowedTools: PLAN_TOOLS, addDirs: [...(spawnOpts.addDirs || []), ...(r.planRepos || []).map((x) => x.path)] };
    }
    // чат ревью (например, после «Нет» на апрув) — инструменты ревью добавляются к разрешениям пользователя
    if (r.line === 'review') spawnOpts = { ...spawnOpts, allowedTools: REVIEW_TOOLS };
    // конфликт без сессии задачи — короткая сессия на своей модели (по умолчанию Sonnet, усилие medium);
    // есть сессия задачи — конфликт решается в ней же, чтобы весь контекст задачи был в одном чате
    if (job.kind === 'conflict' && !resume) {
      const d = settings.dev;
      spawnOpts = { ...spawnOpts, model: d.conflictModel ?? 'sonnet', effort: d.conflictEffort ?? 'medium' };
      this.log(r, { kind: 'info', text: `Конфликт: модель ${spawnOpts.model || 'по умолчанию Claude Code'}, усилие ${spawnOpts.effort || 'по умолчанию'}` });
    }
    const out = await this.spawnClaude(r, prompt, settings.dev, resume, spawnOpts);
    await this.finish(r, statusOf(out), out.errBuf);
  }

  /** После саморевью в чате задачи — снова её сессия, папка и контекст. */
  releaseSession(r) {
    if (!r.heldSession) return;
    Object.assign(r, r.heldSession);
    r.heldSession = null;
  }

  /** Работа задачи кончилась ошибкой или остановлена — очередь её заданий снимаем (с записью в чат). */
  dropQueue(r, status) {
    if (!r.queue?.length) return;
    this.log(r, { kind: 'info', text: `Очередь задачи снята (${r.queue.map((q) => q.note.split('\n')[0]).join('; ')}): работа завершилась со статусом ${status}. Запусти нужное заново.` });
    r.queue = [];
  }

  /** Следующее задание из очереди задачи; агент ждёт ответа — очередь подождёт его. */
  nextQueued(r, status) {
    if (!r.queue?.length) return;
    // сообщение человека, отправленное после итога, — и есть ответ на вопросы; ошибка хода ему не мешает
    if (r.queue[0].handoff && status !== 'stopped') {
      const { job, note } = r.queue.shift();
      this.startJob(r, job, note);
      return;
    }
    if (status !== 'done') { this.dropQueue(r, status); return; }
    if (r.needsAnswer) return;
    const next = r.queue.shift();
    this.startJob(r, next.job, next.note, true);
  }

  async executeReview(r, job, dev) {
    let failed = 0;
    let stopped = false;
    let lastErr = '';
    r.reviewResults = [];
    r.reviewModes = []; // раунд и режим публикации по каждому MR — для шапки запуска
    r.context = null;
    r.approvalAsks = [];
    r.findingAsks = [];
    r.reviewSessions = []; // { ref, sessionId, cwd } — чтобы чат мог продолжить ревью любого MR
    r.chatRef = null;
    const done = (mr, status, text) => {
      const item = { ref: mr.ref, url: mr.url, status, text: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300) };
      r.reviewResults.push(item);
      this.emit('reviewDone', { run: this.summary(r), ...item, total: job.mrs.length, index: r.reviewResults.length });
    };
    // 1) Подготовка по очереди: fetch, клоны и файлы ревью — одновременные git fetch в одном клоне упираются в .lock
    const prepared = [];
    for (const mr of job.mrs) {
      if (r.stopRequested) break;
      try {
        const target = await this.reviewTarget(r, mr);
        this.log(r, { kind: 'info', text: `[${mr.ref}] ${target.how}` });
        try {
          const assets = await this.reviewAssets(r, mr, target);
          this.log(r, { kind: 'info', text: `[${mr.ref}] ${assets.info}` });
          prepared.push({ mr, target, assets });
          r.reviewModes.push({ ref: mr.ref, round: assets.rounds + 1, askMode: assets.askMode, self: !!r.self });
        } catch (e) {
          if (target.cleanup) { try { target.cleanup(); } catch { /* ignore */ } }
          throw e;
        }
      } catch (e) {
        this.log(r, { kind: 'error', text: `[${mr.ref}] не удалось подготовить ревью — ${e.message}` });
        failed++;
        lastErr = e.message;
        done(mr, 'failed', `не удалось подготовить ревью: ${e.message}`);
      }
    }

    // 2) Все агенты разом, у каждого свой worktree mr-review-<iid>; уборка — по завершении каждого
    if (!r.stopRequested && prepared.length) {
      this.log(r, { kind: 'info', text: `Запускаю ${prepared.length} ревью параллельно` });
      const timeSink = []; // время процессов ревью — в Tempo по часам, а не суммой параллельных
      const batchStart = Date.now();
      const outs = await Promise.all(prepared.map(async ({ mr, target, assets }) => {
        let out;
        const track = {}; // id сессии этого MR — чтобы продолжить её после моего решения по замечаниям
        let pending = null;
        try {
          out = await this.spawnClaude(r, assets.prompt, dev, false, {
            // своя модель ревью; пусто — модель по умолчанию из настроек Claude Code (не общее поле «Модель» разработки)
            cwd: target.cwd, appendSystemPrompt: assets.askMode ? REVIEW_ASK_SYSTEM_PROMPT : r.self ? REVIEW_SELF_SYSTEM_PROMPT : REVIEW_SYSTEM_PROMPT,
            allowedTools: REVIEW_TOOLS, model: job.model || '', effort: (r.task ? r.reviewEffort : r.effort) || '',
            addDirs: [assets.dir, ...(assets.worktree ? [path.dirname(assets.worktree)] : [])], tag: mr.ref, track, timeSink,
          });
          // раунд 3+: агент вернул новые замечания, не публикуя их → мне на решение
          if (assets.askMode && statusOf(out) === 'done') {
            const findings = parseFindings(out.result?.text);
            if (findings?.length) {
              pending = {
                ref: mr.ref, url: mr.url, projectPath: mr.projectPath, iid: mr.iid, sha: mr.sha || '', round: assets.rounds + 1,
                findings, sessionId: track.sessionId, cwd: target.cwd, worktree: assets.worktree || '', model: job.model || '', state: 'ask',
                cleanupDir: target.cleanup ? target.cwd : null,
              };
              r.findingAsks.push(pending);
              this.log(r, { kind: 'info', text: `[${mr.ref}] новых замечаний: ${findings.length} — жду твоего решения, в GitLab ничего не публиковала` });
            }
          }
        } catch (e) {
          out = { code: 1, errBuf: e.message };
          this.log(r, { kind: 'error', text: `[${mr.ref}] ${e.message}` });
        } finally {
          try { rmForce(assets.dir); } catch { /* не критично */ }
          // временный клон оставляем, пока ждём решения по замечаниям — сессия живёт в нём
          // временный клон тоже оставляем после ревью своего MR
          if (target.cleanup && !pending && !r.self) {
            try { target.cleanup(); this.log(r, { kind: 'info', text: `[${mr.ref}] временный клон удалён` }); }
            catch (e) { this.log(r, { kind: 'error', text: `[${mr.ref}] не удалось удалить временный клон — ${e.message}` }); }
          }
        }
        const st = statusOf(out);
        if (track.sessionId) r.reviewSessions.push({ ref: mr.ref, sessionId: track.sessionId, cwd: target.cwd });
        // ревью коллеги прошло, блокирующих замечаний нет, апрува нет → спросить, ставить ли апрув.
        // Есть critical/major (открытый тред, Summary или отчёт агента) — апрув не предлагаем и показываем почему.
        // (если новые замечания ждут моего решения — про апрув пока не спрашиваем)
        if (st === 'done' && !r.self && mr.iid && !pending) {
          try {
            const s = await this.myReviewState(mr, out.result?.text);
            if (s.reasons.length) {
              r.approvalAsks.push({ ref: mr.ref, url: mr.url, projectPath: mr.projectPath, iid: mr.iid, sha: mr.sha || '', state: 'blocked', reasons: s.reasons });
              this.log(r, { kind: 'info', text: `[${mr.ref}] апрув не предлагаю: ${s.reasons.join('; ')}` });
            } else if (!s.approvedByMe) {
              r.approvalAsks.push({ ref: mr.ref, url: mr.url, projectPath: mr.projectPath, iid: mr.iid, sha: mr.sha || '', state: 'ask' });
              this.log(r, { kind: 'info', text: `[${mr.ref}] блокирующих замечаний нет — спрашиваю про апрув` });
            }
          } catch (e) { this.log(r, { kind: 'error', text: `[${mr.ref}] не удалось проверить замечания после ревью: ${e.message}` }); }
        }
        if (st !== 'stopped') done(mr, st, out.result?.text || out.errBuf);
        return { st, out };
      }));
      try {
        const w = wallClockTime(timeSink);
        r.agentMs = (r.agentMs || 0) + w.wallMs;
        timelog.addAll(r.key, w.acc, batchStart);
      } catch { /* учёт времени не мешает работе */ }
      for (const { st, out } of outs) {
        if (st === 'stopped') stopped = true;
        else if (st === 'failed') { failed++; lastErr = out.errBuf; }
      }
    } else for (const { target, assets } of prepared) {
      try { rmForce(assets.dir); } catch { /* ignore */ }
      if (target.cleanup) { try { target.cleanup(); } catch { /* ignore */ } }
    }
    if (r.stopRequested) stopped = true;
    // у параллельных ревью сессий несколько: чат продолжает сессию одного MR — сначала того, где апрув не предложен
    // или ждёт решения; другой MR выбирается кнопкой над полем ввода (временный клон пересоздадим при продолжении)
    if (prepared.length > 1 && !r.task) {
      const first = r.approvalAsks.find((a) => a.state === 'blocked') || r.approvalAsks.find((a) => a.state === 'ask');
      const pick = [first?.ref, ...r.reviewSessions.map((x) => x.ref)].find((ref) => ref && r.reviewSessions.some((x) => x.ref === ref));
      if (!pick || !this.pickReviewSession(r, pick)) { r.sessionId = null; r.cwd = null; }
    }
    await this.finish(r, stopped ? 'stopped' : failed ? 'failed' : 'done', lastErr);
  }

  /** Продолжить сессию ревью MR с моим решением по новым замечаниям, затем предложить апрув, если открытых не осталось. */
  async executePublish(r, job, dev) {
    const ask = r.findingAsks.find((a) => a.ref === job.ref);
    const list = job.indices.map((i) => `#${i + 1} [${ask.findings[i].severity}] ${ask.findings[i].title}`).join('; ');
    const message = job.indices.length
      ? `Решение человека по новым замечаниям: опубликуй ТОЛЬКО эти — ${list} — ровно с теми текстами и привязкой к строкам, что подготовлены на шагах 10–11. Остальные новые замечания не публикуй. Затем шаг 12: Summary с учётом опубликованного, перезапуск merge gate; worktree ревью НЕ удаляй. Коротко отчитайся по-русски.`
      : 'Решение человека: новые замечания НЕ публикуй ни одного. Выполни шаг 12: Summary (новых замечаний к публикации нет), перезапуск merge gate; worktree ревью НЕ удаляй. Коротко отчитайся по-русски.';
    r.sessionId = ask.sessionId;
    const out = await this.spawnClaude(r, message, dev, true, {
      cwd: ask.cwd, allowedTools: REVIEW_TOOLS, model: ask.model || '', effort: (r.task ? r.reviewEffort : r.effort) || '', tag: ask.ref,
      addDirs: ask.worktree ? [path.dirname(ask.worktree)] : [],
      appendSystemPrompt: 'This is a non-interactive run started from the ThreadWork desktop app; nobody will answer questions. Follow the human decision in the message exactly. Never switch the branch of the main working tree.',
    });
    const st = statusOf(out);
    if (st === 'done') {
      ask.state = job.indices.length ? 'published' : 'skipped';
      if (ask.cleanupDir) { try { rmForce(ask.cleanupDir); this.log(r, { kind: 'info', text: `[${ask.ref}] временный клон удалён` }); } catch { /* не критично */ } }
      // открытых моих замечаний не осталось и апрува нет → спросить про апрув
      try {
        const s = await this.myReviewState(ask, out.result?.text);
        r.approvalAsks = r.approvalAsks.filter((a) => a.ref !== ask.ref || a.state !== 'blocked');
        if (s.reasons.length) {
          r.approvalAsks.push({ ref: ask.ref, url: ask.url, projectPath: ask.projectPath, iid: ask.iid, sha: ask.sha || '', state: 'blocked', reasons: s.reasons });
          this.log(r, { kind: 'info', text: `[${ask.ref}] апрув не предлагаю: ${s.reasons.join('; ')}` });
        } else if (!s.approvedByMe && !r.approvalAsks.some((a) => a.ref === ask.ref)) {
          r.approvalAsks.push({ ref: ask.ref, url: ask.url, projectPath: ask.projectPath, iid: ask.iid, sha: ask.sha || '', state: 'ask' });
        }
      } catch { /* не критично */ }
    }
    await this.finish(r, st, out.errBuf);
  }

  async finish(r, status, errBuf) {
    r.finishedAt = Date.now();
    r.status = status;
    r.stopRequested = false;
    this.releaseSession(r);
    const reviewJob = r.line === 'review' || ['review', 'publish'].includes(r.jobKind);
    // вопросы агента к человеку («QUESTION: …» в итоговом отчёте) → ждём ответа, уведомление и значок
    r.questions = status === 'done' && !reviewJob ? parseQuestions(r.report) : [];
    r.needsAnswer = r.questions.length > 0;
    if (status === 'failed' && errBuf?.trim()) {
      r.error = errBuf.trim().slice(-800);
      this.log(r, { kind: 'error', text: r.error });
    }
    // истёк вход Claude Code: в чате — кнопка «Войти в Claude» вместо непонятной ошибки 401
    r.authError = status === 'failed' && isAuthError([r.report, errBuf, ...(r.reviewResults || []).map((x) => x.text)].join('\n'));
    if (r.authError) this.log(r, { kind: 'error', text: 'Claude Code: истёк вход. Нажми «Войти в Claude», войди в браузере и повтори запуск.' });
    if (status === 'done' && r.jobKind === 'plan') await this.handlePlan(r);
    await this.collectGitInfo(r).catch(() => {});
    // MR создан или поправлен (ветка запушена) → у задачи в Jira обязательно должны быть компоненты
    if (status === 'done' && !reviewJob && r.repos.some((x) => x.git?.commits > 0 && x.git.unpushed === 0)) {
      await this.ensureComponents(r);
    }
    this.log(r, { kind: 'info', text: `Завершено: ${r.status}` });
    this.emit('finished', this.summary(r));
    this.nextQueued(r, status);
    this.pump();
  }

  /** Вики hq-llm-wiki для разработки: { dir, email, push } или null (выключена в настройках или папки нет). */
  async wikiFor(settings) {
    const w = settings.wiki || {};
    if (w.enabled === false) return null;
    const dir = resolveWikiDir({ configured: w.path, reposDir: settings.review?.reposDir, exists: fs.existsSync });
    if (!dir) return null;
    // ключ личных файлов вики (tasks_<email>.md) — git user.email в нижнем регистре, как велит WIKI.md
    const email = (await git(dir, ['config', 'user.email']).catch(() => '')).trim().toLowerCase();
    return { dir, email, push: !!w.push };
  }

  /** Создать (или переиспользовать) worktree репозитория внутри папки задачи. */
  /**
   * Локальный git-клон репозитория из настроек. Если по пути лежит другой репозиторий (например, у hq.tests
   * указан весь SalesCentral), ищем нужный среди его сабмодулей по .gitmodules (master/hq.tests).
   */
  async resolveRepoPath(repo) {
    if (!repo.path || !fs.existsSync(repo.path)) throw new Error(`Не найден локальный клон ${repo.gitlab}: укажите путь в Настройки → Проекты`);
    const target = normalizeRepoUrl(repo.gitlab);
    const origin = normalizeRepoUrl(await git(repo.path, ['remote', 'get-url', 'origin']).catch(() => ''));
    if (!target || origin === target) return repo.path;
    let gm = '';
    try { gm = fs.readFileSync(path.join(repo.path, '.gitmodules'), 'utf8'); } catch { /* нет сабмодулей */ }
    for (const block of gm.split(/\n(?=\[submodule)/)) {
      const p = (block.match(/^\s*path\s*=\s*(.+)$/m) || [])[1];
      const u = (block.match(/^\s*url\s*=\s*(.+)$/m) || [])[1];
      if (!p || !u || submoduleProjects(`url = ${u}`, origin)[0] !== target) continue;
      const sub = path.join(repo.path, p.trim());
      if (fs.existsSync(path.join(sub, '.git'))) return sub;
      throw new Error(`${repo.gitlab} — сабмодуль ${p.trim()} в ${repo.path}, но он не инициализирован (git submodule update --init ${p.trim()})`);
    }
    throw new Error(`По пути ${repo.path} лежит ${origin || 'не git-репозиторий'}, а не ${repo.gitlab}: поправьте путь в Настройки → Проекты`);
  }

  /** worktree внутри клона не должен быть виден в git status клона: если .claude/worktrees не в .gitignore — пишем в локальный info/exclude. */
  async ignoreClaudeWorktrees(repoPath) {
    if (await gitOk(repoPath, ['check-ignore', '-q', '.claude/worktrees/x'])) return;
    try {
      let file = (await git(repoPath, ['rev-parse', '--git-path', 'info/exclude'])).trim();
      if (!path.isAbsolute(file)) file = path.join(repoPath, file);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      fs.writeFileSync(file, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}/.claude/worktrees/\n`);
    } catch { /* не критично: worktree просто будет виден как неотслеживаемая папка */ }
  }

  /** MR репозитория с исходной веткой branch (любое состояние). */
  mrsOfBranch(repo, branch) {
    return gitlab.api(`projects/${encodeURIComponent(repo.gitlab)}/merge_requests?state=all&source_branch=${encodeURIComponent(branch)}&per_page=20`);
  }

  /** Ветка прошлого раунда со смерженным MR: где она открыта и какие её коммиты в MR не вошли — для промпта. */
  async formerBranch(r, repo, mr, base) {
    const repoPath = await this.resolveRepoPath(repo);
    await git(repoPath, ['fetch', 'origin', base]);
    const out = await git(repoPath, ['log', '--no-merges', '--format=%h %s', '-20', `refs/heads/${mr.branch}`, '--not', mr.sha, `origin/${base}`]).catch(() => '');
    return {
      name: repo.name, url: mr.web_url, mergedAt: mr.merged_at, oldBranch: mr.branch,
      oldWorktree: await worktreeOf(repoPath, mr.branch), extra: String(out).split('\n').map((x) => x.trim()).filter(Boolean),
    };
  }

  async ensureRepo(r, repo, { branch, base, mode, line: lineIn }) {
    // worktree линии — в своей папке задачи KEY/<линия> (у подключённой сессии cwd чужой, туда не кладём)
    const line = lineIn || r.line;
    const root = this.lineRoot(r, line);
    const known = r.repos.find((x) => x.name === repo.name && x.branch === branch);
    if (known && fs.existsSync(path.join(known.worktree, '.git'))) {
      known.base = base || known.base;
      known.line ||= line;
      return known;
    }
    // в одной линии у репозитория одна запись; другая линия — своя запись и свой worktree
    const keep = (x) => !(x.name === repo.name && (x.line || line) === line);
    const repoPath = await this.resolveRepoPath(repo);
    // где worktree: подпапка папки задачи или внутри клона (Настройки → «worktree разработки внутри клона»)
    let wt = path.normalize(devWorktreePath({
      inClone: !!store.getSettings().dev.worktreesInClone, root, repoPath, repoName: repo.name, key: r.key, line,
    }));
    // ветка уже открыта в другом worktree этого репозитория (Claude Code, прошлый запуск) — работаем там, а не падаем
    const existing = await worktreeOf(repoPath, branch);
    if (existing && path.resolve(existing) !== path.resolve(wt)) {
      const entry = { name: repo.name, gitlab: repo.gitlab, repoPath, worktree: existing, branch, base, line, testCommand: repo.testCommand, shared: true };
      r.repos = r.repos.filter(keep).concat(entry);
      this.log(r, { kind: 'info', text: `${repo.name}: ветка ${branch} уже открыта в ${existing} — работаю там (этот worktree ThreadWork не удаляет)` });
      await git(existing, ['fetch', 'origin', base]).catch(() => {});
      return entry;
    }
    // в папке уже открыта другая ветка (прошлый раунд переоткрытой задачи) — новый worktree рядом: hq-2, hq-3…
    const wtBase = wt;
    for (let n = 2; fs.existsSync(path.join(wt, '.git')) && (await git(wt, ['branch', '--show-current']).catch(() => '')).trim() !== branch; n++) wt = `${wtBase}-${n}`;
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    if (store.getSettings().dev.worktreesInClone) await this.ignoreClaudeWorktrees(repoPath);
    this.log(r, { kind: 'info', text: `${repo.name}: git fetch${repoPath !== repo.path ? ` (${repoPath})` : ''}` });
    await git(repoPath, ['fetch', 'origin', base]);

    const hasLocal = await gitOk(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    const hasRemote = hasLocal ? false : await gitOk(repoPath, ['ls-remote', '--exit-code', '--heads', 'origin', branch]);
    try {
      if (fs.existsSync(path.join(wt, '.git'))) {
        // папка осталась от прошлого запуска
      } else if (hasLocal) {
        await git(repoPath, ['worktree', 'add', wt, branch]);
      } else if (hasRemote) {
        await git(repoPath, ['fetch', 'origin', branch]);
        await git(repoPath, ['worktree', 'add', '-b', branch, wt, `origin/${branch}`]);
      } else if (mode === 'mr') {
        throw new Error(`Ветка ${branch} не найдена ни локально, ни на origin`);
      } else {
        await git(repoPath, ['worktree', 'add', '-b', branch, wt, `origin/${base}`]);
      }
    } catch (e) {
      if (/already checked out|is already used by worktree/.test(e.message)) {
        throw new Error(`Ветка ${branch} уже открыта в другом месте (${repoPath}?). Переключите там ветку или удалите старый worktree. ${e.message}`);
      }
      throw e;
    }
    const entry = { name: repo.name, gitlab: repo.gitlab, repoPath, worktree: wt, branch, base, line, testCommand: repo.testCommand };
    // worktree прошлой ветки остаётся на диске до удаления запуска
    r.formerRepos = [...(r.formerRepos || []), ...r.repos.filter((x) => !keep(x) && !x.shared && path.resolve(x.worktree) !== path.resolve(wt))];
    r.repos = r.repos.filter(keep).concat(entry);
    this.log(r, { kind: 'info', text: `${repo.name}: worktree ${wt} на ветке ${branch} (база origin/${base})` });
    return entry;
  }

  /** Один процесс Claude. Возвращает { result, code, errBuf, stopped }; статус запуска выставляет вызывающий. */
  spawnClaude(r, prompt, dev, resume, opts = {}) {
    // режим разрешений: пусто — как в Claude Code пользователя (defaultMode из ~/.claude/settings.json);
    // permissions.allow оттуда Claude подхватывает сам — агенту разрешено всё то же, что пользователю
    const mode = opts.permissionMode ?? dev.permissionMode ?? 'acceptEdits';
    const args = ['-p', '--output-format', 'stream-json', '--verbose', ...permissionArgs(mode)];
    // разработке (не ревью) добавляем сборку и тесты .NET из skill — даже если в настройках сохранён старый список
    const tools = splitToolList(opts.allowedTools ?? `${dev.allowedTools || ''} ${DEV_EXTRA_TOOLS}`);
    if (tools.length) args.push('--allowedTools', tools.join(','));
    // модель: явная (ревью) → выбранная анализом для этой задачи (и все продолжения её сессии) → общая из настроек
    const model = opts.model ?? (r.model || dev.model);
    if (model) args.push('--model', model);
    // усилие: явное (ревью) → из настроек разработки → по умолчанию Claude Code (~/.claude/settings.json)
    const effort = opts.effort ?? (r.effort || dev.effort || '');
    if (effort) args.push('--effort', effort);
    // к разработчику агент обращается всегда нейтрально, без рода
    const sys = [opts.appendSystemPrompt, NEUTRAL_NOTE].filter(Boolean).join(' ');
    if (sys) args.push('--append-system-prompt', sys);
    const cwd = opts.cwd || r.cwd || r.dir;
    // ревью и публикация замечаний (свои процессы в клонах) — не работа по коду задачи
    const isReview = r.line === 'review' || ['review', 'publish'].includes(r.jobKind);
    // worktree вне рабочей папки (другая линия, внутри клона, ветка открыта в другом месте) — открываем агенту доступ
    const outside = opts.tag ? [] : (r.repos || []).map((x) => x.worktree).filter((w) => w && !isUnder(w, [cwd]));
    // папки этого запуска — в их .claude/tasks агент правит файл задачи без вопроса (isTaskFileEdit)
    r.permRoots = [...new Set([...(r.permRoots || []), cwd, ...(r.repos || []).map((x) => x.worktree)].filter(Boolean))].slice(-20);
    // вики (hq-llm-wiki) — всем сессиям разработки этой задачи; ревью её не получает (у него свои addDirs и cwd)
    const wiki = !isReview && r.wikiDir && fs.existsSync(r.wikiDir) ? [r.wikiDir] : [];
    for (const d of new Set([...(opts.addDirs || []), ...outside, ...wiki])) args.push('--add-dir', d);
    if (resume && r.sessionId) args.push('--resume', r.sessionId);
    // сессии Claude ищутся по пути папки: если временный клон ревью уже удалён, пустая папка с тем же путём позволит продолжить
    // и папка задачи для её первой сессии должна существовать
    if (cwd && !fs.existsSync(cwd) && (!opts.tag || (resume && r.sessionId))) { try { fs.mkdirSync(cwd, { recursive: true }); } catch { /* ignore */ } }
    if (!resume && !opts.tag) r.context = null; // новая сессия — контекст с нуля
    if (!opts.tag || !r.agents) r.agents = { running: {}, finished: 0 };
    // для продолжения сессии и терминала: сессии Claude привязаны к папке (у чата задачи — только её сессия)
    const ownSession = !opts.tag || !r.task;
    if (ownSession) r.cwd = cwd;
    return Promise.resolve(this.brokerReady).then((broker) => new Promise((resolve) => {
      // «Стоп» нажали, пока готовилась папка: процесса ещё не было — не стартуем
      if (r.stopRequested) { resolve({ result: null, code: null, errBuf: '', stopped: true }); return; }
      // неразрешённые правилами действия Claude не отклоняет молча, а спрашивает человека в чате запуска
      const permFile = broker && mode !== 'bypassPermissions' ? this.permConfigFile(r, broker, opts.tag || '') : '';
      if (permFile) args.push('--mcp-config', permFile, '--permission-prompt-tool', PERM_TOOL_FULL);
      this.log(r, { kind: 'info', text: `Claude Code ${resume ? 'продолжает сессию' : 'стартует'} (${mode || 'режим разрешений как в Claude Code'}${permFile ? '; что не разрешено правилами — спросит здесь' : ''})` });

      const child = isWin
        ? spawn([quoteCmdArg(dev.claudePath || 'claude'), ...args.map(quoteCmdArg)].join(' '), { cwd, shell: true, windowsHide: true })
        : spawn(dev.claudePath || 'claude', args, { cwd });
      // у одного запуска может быть несколько процессов (параллельное ревью)
      if (!this.procs.has(r.id)) this.procs.set(r.id, new Set());
      this.procs.get(r.id).add(child);
      r.procCount = this.procs.get(r.id).size; // сколько процессов Claude идёт (параллельное ревью — по одному на MR)
      const tag = opts.tag ? `[${opts.tag}] ` : '';
      r.status = 'running';
      r.replyAt = null;
      const started = Date.now();
      // честный учёт времени Claude: ревью → Code review; разработка → Development,
      // команды с тестами → Testing, новая задача до первой правки файла → Research
      // план задачи — целиком исследование (Research)
      const clock = createActivityClock(isReview ? 'review' : r.jobKind === 'plan' ? 'research' : 'development',
        { researchFirst: !isReview && r.jobKind === 'task', splitTesting: !isReview && r.jobKind !== 'plan' }, started);
      this.touch(r);

      let buf = '';
      let result = null;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            const ev = JSON.parse(line);
            clock.onEvent(ev);
            // заполнение контекста — одной сессии (у параллельного ревью их несколько: считаем первую)
            if (!tag || !r.context?.tag || r.context.tag === tag) {
              r.context = { ...updateContext(r.context, ev, ccSettings().autoCompactWindow), tag, at: Date.now() };
              if (!r.context.effort && r.context.model) r.context.effort = effort || effortFor(ccSettings(), r.context.model, process.env);
            }
            // агенты сессии (субагенты Claude): кто сейчас работает и сколько уже закончили
            if (ev?.type === 'system' && ev.subtype === 'init' && Array.isArray(ev.skills)) {
              // скиллы этого запуска для подсказки «/» в чате; последний список — и для запусков, где init ещё не было
              r.skills = ev.skills;
              r.skillPlugins = (ev.plugins || []).filter((p) => p?.path && p.path !== 'builtin').map((p) => ({ name: p.name, path: p.path }));
              store.setState('ccSkills', { skills: r.skills, plugins: r.skillPlugins, at: Date.now() });
            }
            const ag = updateAgents(r.agents, ev);
            if (ag.finished !== (r.agents?.finished || 0) || Object.keys(ag.running).length !== Object.keys(r.agents?.running || {}).length || ev.parent_tool_use_id) { r.agents = ag; this.touch(r); } else r.agents = ag;
            // параллельное ревью (tag) — несколько процессов, один ответ ещё не конец работы
            if (!tag) r.replyAt = replyDoneAt(r.replyAt, ev, r.agents);
          } catch { /* не JSON */ }
          for (const e of parseStreamLine(line)) {
            if (e.kind === 'init') { if (ownSession) r.sessionId = e.sessionId; if (opts.track) opts.track.sessionId = e.sessionId; }
            if (e.kind === 'result' && e.sessionId && opts.track) opts.track.sessionId = e.sessionId;
            if (e.kind === 'result') {
              result = e;
              r.costUsd = (r.costUsd || 0) + (e.costUsd || 0);
              if (e.sessionId && ownSession) r.sessionId = e.sessionId;
              r.report = e.text;
              if (r.jobKind === 'plan') (r.planTexts ||= []).push(e.text);
            }
            this.log(r, tag ? { ...e, text: tag + e.text, ...(e.label ? { label: tag + e.label } : {}) } : e);
          }
        }
      });
      let errBuf = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { errBuf = (errBuf + d).slice(-4000); });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);

      child.on('close', (code) => {
        const set = this.procs.get(r.id);
        if (set) { set.delete(child); if (!set.size) this.procs.delete(r.id); }
        r.procCount = this.procs.get(r.id)?.size || 0;
        r.replyAt = null;
        // параллельные процессы одного запуска (ревью нескольких MR) — время по часам считает вызывающий
        if (!opts.timeSink) r.agentMs = (r.agentMs || 0) + (Date.now() - started);
        // процесс Claude закончился — его агенты больше не работают
        if (r.agents && !(this.procs.get(r.id)?.size)) r.agents = { running: {}, finished: r.agents.finished || 0 };
        // фактическое усилие — из файла сессии Claude Code (там оно записано у каждого ответа)
        try {
          const sid = opts.track?.sessionId || r.sessionId;
          const file = sid && require('./ccsessions.cjs').fileOf(sid);
          const eff = file && lastEffort(fs.readFileSync(file, 'utf8').slice(-400000));
          if (eff && r.context && (!tag || r.context.tag === tag)) r.context.effort = eff;
        } catch { /* показ усилия не мешает работе */ }
        try {
          if (opts.timeSink) opts.timeSink.push({ acc: clock.finish(), start: started, end: Date.now() });
          else timelog.addAll(r.key, clock.finish(), started);
        } catch { /* учёт времени не мешает работе */ }
        // процесс закончился — его запросы разрешений больше никто не ждёт
        this.expirePermissions(r, opts.tag || '');
        resolve({ result, code, errBuf, stopped: !!r.stopRequested });
      });
    }));
  }

  /** Файл --mcp-config с MCP-сервером разрешений для этого запуска (и тега параллельного ревью). */
  permConfigFile(r, broker, tag) {
    try {
      const dir = path.join(app.getPath('userData'), 'permissions');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, safeFileName(`${r.id}${tag ? '-' + tag : ''}.json`, 'run.json'));
      // в установленном приложении скрипт лежит рядом с app.asar (asarUnpack) — Claude запускает его как обычный файл
      const script = path.join(__dirname, 'permmcp.cjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
      const cfg = permissionMcpConfig({ execPath: process.execPath, script, url: broker.url, token: broker.token, runId: r.id, tag });
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
      return file;
    } catch (e) {
      this.log(r, { kind: 'error', text: `Не удалось подключить запросы разрешений: ${e.message}` });
      return '';
    }
  }

  /** Скиллы для подсказки «/» в чате запуска: [{ name, description }]. */
  skillList(id) {
    const r = this.runs.get(id);
    const g = store.getState('ccSkills', null) || {};
    return require('./skills.cjs').list({ skills: r?.skills || g.skills || [], plugins: r?.skillPlugins || g.plugins || [], cwd: r?.cwd || '' });
  }

  /** Запрос разрешения от агента: правило «до конца запуска» → сразу да, иначе карточка в чате и ожидание человека. */
  askPermission({ runId, tag = '', toolName, input = {}, toolUseId = '' }) {
    const r = this.runs.get(runId);
    if (!r) return Promise.resolve(permissionReply('deny', input, 'the run is not found in ThreadWork'));
    if (isTaskFileEdit(toolName, input, r.permRoots || [r.cwd, r.dir])) {
      this.log(r, { kind: 'info', text: `🔓 Файл задачи — без вопроса: ${describePermission(toolName, input).detail.slice(0, 200)}` });
      return Promise.resolve(permissionReply('allow', input));
    }
    // вопрос человеку правилом не «разрешить» — без ответов Claude ничего не узнает
    const question = toolName === 'AskUserQuestion';
    if (!question && permissionAllowed(r.permAllow, toolName, input)) {
      this.log(r, { kind: 'info', text: `🔓 Разрешено правилом запуска: ${describePermission(toolName, input).detail.slice(0, 200) || toolName}` });
      return Promise.resolve(permissionReply('allow', input));
    }
    const saved = rulesFromAllow(this.savedAllow());
    if (!question && permissionAllowed(saved, toolName, input)) {
      const rule = saved.find((x) => permissionAllowed([x], toolName, input));
      this.log(r, { kind: 'info', text: `🔓 Разрешено правилом ${rule.label} из ~/.claude/settings.json: ${describePermission(toolName, input).detail.slice(0, 200) || toolName}` });
      return Promise.resolve(permissionReply('allow', input));
    }
    const id = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const ask = { id, tag, toolName, toolUseId, ...describePermission(toolName, input), rule: permissionRule(toolName, input).label, rules: ruleVariants(toolName, input), aiPending: ['Bash', 'PowerShell'].includes(toolName), at: Date.now(), state: 'ask' };
    if (question) Object.assign(ask, { questions: askQuestions(input), rules: [], aiPending: false });
    r.permissionAsks = [...(r.permissionAsks || []).slice(-19), ask];
    this.log(r, { kind: 'info', text: question ? `❓ ${tag ? `[${tag}] ` : ''}Claude спрашивает: ${ask.detail.split('\n')[0].slice(0, 200)}` : `🔐 ${tag ? `[${tag}] ` : ''}Claude просит разрешение: ${ask.title}${ask.detail ? ' — ' + ask.detail.split('\n')[0].slice(0, 200) : ''}` });
    this.emit('permission', r, ask);
    if (ask.aiPending) this.suggestRule(r, ask, toolName, input);
    return new Promise((resolve) => this.permWaiters.set(id, { resolve, input, runId, toolName }));
  }

  /**
   * Подсказка правила от дешёвой модели (dev.summaryModel) — в фоне, карточка уже показана с вариантами по словам команды.
   * Ответ проверяется (validRule/ruleFromAi): тот же инструмент, префикс команды; не подошёл — просто нет подсказки.
   */
  async suggestRule(r, ask, toolName, input) {
    try {
      const res = await summarizer.runClaude(prompts.permRulePrompt({ toolName, command: input.command, variants: ask.rules }), store.getSettings().dev.summaryModel || 'haiku');
      const label = ruleFromAi(res.text, toolName);
      if (label) { ask.aiRule = label; ask.rules = [label, ...ask.rules.filter((x) => x !== label)]; }
      else ask.aiError = 'модель не дала подходящего правила';
    } catch (e) {
      ask.aiError = String(e.message || e).slice(0, 200);
    }
    ask.aiPending = false;
    this.touch(r);
  }

  /** permissions.allow из ~/.claude/settings.json; файла нет или он не разбирается — пусто. */
  savedAllow() {
    try {
      const file = path.join(require('os').homedir(), '.claude', 'settings.json');
      return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))?.permissions?.allow || [];
    } catch { return []; }
  }

  /**
   * Правило «навсегда» — в permissions.allow файла ~/.claude/settings.json (его читают и агенты, и обычный Claude Code).
   * Файл не разбирается — не трогаем, чтобы не затереть настройки.
   */
  persistAllowRule(label) {
    const file = path.join(require('os').homedir(), '.claude', 'settings.json');
    let cur = {};
    if (fs.existsSync(file)) cur = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const next = withAllowRule(cur, label);
    if (!next) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.threadwork.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
    fs.renameSync(tmp, file);
    return true;
  }

  /** Ответ человека: allow — один раз, always — и дальше в этом запуске (по правилу), forever — ещё и в settings.json, deny — отказ с причиной для Claude. */
  decidePermission(runId, askId, decision, message = '', chosen = '', picks = null) {
    const r = this.runs.get(runId);
    const ask = (r?.permissionAsks || []).find((a) => a.id === askId);
    if (!r || !ask) throw new Error('Запрос разрешения не найден');
    const w = this.permWaiters.get(askId);
    if (ask.state !== 'ask' || !w) { if (ask.state === 'ask') { ask.state = 'expired'; this.touch(r); } throw new Error('Claude этот запрос уже не ждёт'); }
    if (decision === 'answer') {
      const updated = questionInput(w.input, picks || {});
      if (!updated) throw new Error('Ответь на все вопросы');
      this.permWaiters.delete(askId);
      ask.state = 'answered';
      ask.answers = updated.answers;
      this.log(r, { kind: 'info', text: `💬 Ответ: ${Object.entries(updated.answers).map(([q, a]) => `${q} → ${a}`).join('; ').slice(0, 600)}` });
      w.resolve({ behavior: 'allow', updatedInput: updated });
      return true;
    }
    if ((decision === 'always' || decision === 'forever') && chosen) {
      const c = String(chosen).trim();
      if (!validRule(c, w.toolName)) throw new Error(`Правило «${c}» не подходит: нужно ${w.toolName} или ${w.toolName}(…) одной строкой, без кавычек`);
      ask.rule = c;
    }
    this.permWaiters.delete(askId);
    ask.state = decision === 'deny' ? 'denied' : decision === 'always' || decision === 'forever' ? 'always' : 'allowed';
    if (message) ask.message = String(message).slice(0, 1000);
    if (decision === 'forever') {
      try {
        const added = this.persistAllowRule(ask.rule);
        this.log(r, { kind: 'info', text: added ? `📌 Правило ${ask.rule} добавлено в permissions.allow (~/.claude/settings.json)` : `📌 Правило ${ask.rule} уже есть в permissions.allow` });
      } catch (e) {
        this.log(r, { kind: 'error', text: `Не удалось записать правило ${ask.rule} в ~/.claude/settings.json: ${e.message}. Разрешено до конца запуска.` });
      }
    }
    if (decision === 'always' || decision === 'forever') {
      const rule = parseRule(ask.rule) || permissionRule(w.toolName, w.input);
      if (!permissionAllowed(r.permAllow, w.toolName, w.input)) r.permAllow = [...(r.permAllow || []), rule];
    }
    this.log(r, { kind: 'info', text: `${decision === 'deny' ? '⛔ Отказано' : '✅ Разрешено'}${decision === 'always' ? ` (и дальше в этом запуске: ${ask.rule})` : decision === 'forever' ? ` (навсегда: ${ask.rule})` : ''}: ${ask.title}${message ? ' — ' + message : ''}` });
    w.resolve(permissionReply(decision, w.input, message));
    return true;
  }

  /** Процесс Claude закончился (или остановлен) — его открытые запросы закрываем отказом. */
  expirePermissions(r, tag = '') {
    let changed = false;
    for (const a of r.permissionAsks || []) {
      if (a.state !== 'ask' || (a.tag || '') !== tag) continue;
      a.state = 'expired';
      changed = true;
      const w = this.permWaiters.get(a.id);
      if (w) { this.permWaiters.delete(a.id); w.resolve(permissionReply('deny', w.input, 'the Claude process ended')); }
    }
    if (changed) this.touch(r);
  }

  async collectGitInfo(r) {
    for (const repo of r.repos) {
      if (!fs.existsSync(repo.worktree)) continue;
      const base = `origin/${repo.base}`;
      const [ahead, stat, dirty] = await Promise.all([
        git(repo.worktree, ['rev-list', '--count', `${base}..HEAD`]).catch(() => '0'),
        git(repo.worktree, ['diff', '--shortstat', `${base}...HEAD`]).catch(() => ''),
        git(repo.worktree, ['status', '--porcelain=v2']).catch(() => ''),
      ]);
      const unpushed = await git(repo.worktree, ['rev-list', '--count', '@{u}..HEAD']).catch(() => ahead);
      // неотслеживаемое — сборочные хвосты; сабмодуль не на пине — рассинхрон, не правка (push не мешает)
      const st = parseGitStatus(dirty);
      const subDrift = [];
      for (const s of st.submodules) {
        const actual = await git(path.join(repo.worktree, s.path), ['rev-parse', 'HEAD']).catch(() => '');
        subDrift.push({ path: s.path, pinned: s.pinned.slice(0, 8), actual: actual.slice(0, 8) });
      }
      repo.git = {
        commits: Number(ahead) || 0, unpushed: Number(unpushed) || 0, stat,
        uncommitted: st.uncommitted, untracked: st.untracked, subDrift,
      };
    }
    this.touch(r);
  }

  /** Компоненты проекта Jira задачи — для промпта агента; ошибка не мешает запуску. */
  async componentsFor(r) {
    try { return await jira.projectComponents(r.key.split('-')[0]); }
    catch (e) { this.log(r, { kind: 'error', text: `Jira: не удалось загрузить компоненты проекта — ${e.message}` }); return []; }
  }

  /** Изменённые файлы веток запуска (repo/путь) — для подбора компонентов, если агент их не назвал. */
  async changedFiles(r) {
    const files = [];
    for (const repo of r.repos) {
      if (!fs.existsSync(repo.worktree)) continue;
      const out = await git(repo.worktree, ['diff', '--name-only', `origin/${repo.base}...HEAD`]).catch(() => '');
      for (const f of out.split('\n').map((x) => x.trim()).filter(Boolean)) files.push(`${repo.name}/${f}`);
    }
    return files.slice(0, 300);
  }

  /**
   * MR создан/поправлен → в задаче Jira должны быть компоненты. Пишет приложение, не агент:
   * имена из строки COMPONENTS: отчёта агента, иначе (если у задачи компонентов нет) — подбор дешёвой моделью по файлам.
   * Только добавляет; «No deploy» снимается, когда появляется настоящий компонент. Возвращает строку для лога или null.
   */
  async ensureComponents(r) {
    if (r.line === 'review' || !r.key) return null;
    try {
      const available = await jira.projectComponents(r.key.split('-')[0]);
      if (!available.length) return null;
      const names = available.map((c) => c.name);
      const issue = await jira.getIssue(r.key);
      const current = (issue.fields.components || []).map((c) => c.name);
      let picked = parseComponents(r.report, names) || [];
      let how = 'по отчёту агента';
      if (!picked.length) {
        if (current.length) return null; // агент не назвал, а в задаче они уже есть — не трогаем
        const files = await this.changedFiles(r);
        if (files.length) {
          const res = await summarizer.runClaude(prompts.componentsPickPrompt({ key: r.key, summary: r.summary, files, components: available }), store.getSettings().dev.summaryModel || 'haiku');
          picked = parseComponents(res.text, names) || [];
          how = 'подобраны по изменённым файлам';
        }
      }
      const plan = planComponents(current, picked);
      if (!plan.add.length && !plan.remove.length) {
        if (current.length) return null;
        const text = `Jira: не удалось определить компоненты ${r.key} — поставь их в задаче вручную`;
        this.log(r, { kind: 'error', text });
        return text;
      }
      await jira.updateComponents(r.key, plan.add, plan.remove);
      const text = `Jira: компоненты ${r.key} — добавлены ${plan.add.join(', ') || '—'}${plan.remove.length ? `, снято ${plan.remove.join(', ')}` : ''} (${how})`;
      this.log(r, { kind: 'info', text });
      return text;
    } catch (e) {
      const text = `Jira: не удалось поставить компоненты ${r.key} — ${e.message}`;
      this.log(r, { kind: 'error', text });
      return text;
    }
  }

  /** Смерженный MR, в который уже вошёл HEAD ветки repo, или null (ошибка GitLab — null: push не блокируем). */
  async mergedMrOf(repo) {
    try {
      const head = (await git(repo.worktree, ['rev-parse', 'HEAD'])).trim();
      const base = `projects/${encodeURIComponent(repo.gitlab)}/merge_requests`;
      const list = await gitlab.api(`${base}?state=merged&source_branch=${encodeURIComponent(repo.branch)}&per_page=20`);
      const merged = [];
      for (const m of list || []) {
        const commits = m.sha === head ? [] : await gitlab.api(`${base}/${m.iid}/commits?per_page=100`).catch(() => []);
        merged.push({ iid: m.iid, sha: m.sha, web_url: m.web_url, commits: (commits || []).map((c) => c.id) });
      }
      return mergedMrFor(head, merged);
    } catch { return null; }
  }

  /** Push веток с новыми коммитами и draft MR там, где его ещё нет. Только по кнопке пользователя. */
  async pushAndMr(id) {
    const r = this.runs.get(id);
    if (!r) throw new Error('Запуск не найден');
    if (ACTIVE.includes(r.status)) throw new Error('Агент ещё работает');
    await this.collectGitInfo(r);
    const results = [];
    // сабмодули (hq.tests) — раньше родителя (hq), чтобы указатель в MR сразу был на существующий коммит
    const gitmodules = {};
    for (const x of r.repos) { try { gitmodules[x.name] = fs.readFileSync(path.join(x.worktree, '.gitmodules'), 'utf8'); } catch { /* нет сабмодулей */ } }
    for (const repo of pushOrder(r.repos, gitmodules)) {
      if (!repo.git?.commits && !repo.git?.unpushed) { results.push(`${repo.name}: нет коммитов — пропущен`); continue; }
      if (repo.git.uncommitted) { results.push(`${repo.name}: есть незакоммиченные изменения — пропущен`); continue; }
      // ветка уже смержена (squash + удаление ветки): push создал бы её заново и дубль draft MR с теми же коммитами
      const merged = await this.mergedMrOf(repo);
      if (merged) { results.push(`${repo.name}: ветка уже смержена в ${merged.web_url} — новых коммитов нет, пропущен`); continue; }
      await git(repo.worktree, ['push', '-u', 'origin', repo.branch]);
      const existing = await gitlab.api(`projects/${encodeURIComponent(repo.gitlab)}/merge_requests?state=opened&source_branch=${encodeURIComponent(repo.branch)}`);
      if (existing.length) {
        results.push(`${repo.name}: запушено, MR уже есть — ${existing[0].web_url}`);
        continue;
      }
      const title = `${r.key} ${r.summary || ''}`.trim();
      const description = `${r.report || ''}\n\n_Подготовлено с помощью Claude Code через ThreadWork._`.trim();
      const out = await run('glab', ['mr', 'create', '--draft', '--source-branch', repo.branch, '--target-branch', repo.base,
        '--title', title, '--description', description, '--yes'], repo.worktree);
      const url = (out.match(/https?:\/\/\S+/) || [out])[0];
      results.push(`${repo.name}: запушено, создан draft MR ${url}`);
    }
    for (const t of results) this.log(r, { kind: 'info', text: t });
    await this.collectGitInfo(r);
    if (results.some((t) => t.includes('запушено'))) {
      const c = await this.ensureComponents(r);
      if (c) results.push(c);
    }
    return results;
  }

  stop(id) {
    const r = this.runs.get(id);
    if (!r) return;
    if (r.status === 'queued') {
      r.status = 'stopped';
      r.pending = null;
      this.dropQueue(r, 'stopped');
      this.touch(r);
      return;
    }
    if (!ACTIVE.includes(r.status)) return;
    this.dropQueue(r, 'stopped'); // «Стоп» останавливает и то, что ждало своей очереди
    r.stopRequested = true; // и для подготовки ревью, если процессы ещё не запущены
    for (const child of this.procs.get(id) || []) killTree(child);
  }

  /** Окно консоли с `claude auth login`: вход делает сам человек в браузере, токен хранит Claude Code. */
  openLogin() {
    const claude = store.getSettings().dev.claudePath || 'claude';
    if (isWin) spawn(`start "Вход в Claude" cmd /k ${quoteCmdArg(claude)} auth login`, { shell: true, detached: true }).unref();
    else spawn('x-terminal-emulator', ['-e', `${claude} auth login`], { detached: true }).unref();
  }

  /** Интерактивная сессия Claude в терминале в папке задачи. */
  openTerminal(id) {
    const r = this.runs.get(id);
    const dir = r?.cwd || r?.dir;
    if (!dir || !fs.existsSync(dir)) throw new Error('Нет рабочей папки');
    const claude = store.getSettings().dev.claudePath || 'claude';
    const resume = r.sessionId ? ` --resume ${r.sessionId}` : '';
    if (isWin) spawn(`start "${r.id}" /D "${dir}" cmd /k ${quoteCmdArg(claude)}${resume}`, { shell: true, detached: true }).unref();
    else spawn('x-terminal-emulator', ['-e', `${claude}${resume}`], { cwd: dir, detached: true }).unref();
  }

  openEditor(id) {
    const r = this.runs.get(id);
    const dir = r?.dir || r?.cwd;
    if (!dir || !fs.existsSync(dir)) throw new Error('Нет рабочей папки');
    spawn(`code ${quoteCmdArg(dir)}`, { shell: true, detached: true, windowsHide: true }).unref();
  }

  async diff(id) {
    const r = this.runs.get(id);
    if (!r) return '';
    const parts = [];
    for (const repo of r.repos) {
      if (!fs.existsSync(repo.worktree)) continue;
      const d = await git(repo.worktree, ['diff', `origin/${repo.base}...HEAD`]).catch((e) => e.message);
      const wip = await git(repo.worktree, ['diff', 'HEAD']).catch(() => '');
      parts.push(`### ${repo.name} (${repo.branch} ← origin/${repo.base})\n${d || '(нет изменений)'}${wip ? `\n\n### ${repo.name}: незакоммиченное\n${wip}` : ''}`);
    }
    return parts.join('\n\n');
  }

  fullLog(id) { return this.runs.get(id)?.log || []; }

  /** Удалить worktree (ветки остаются) и запись о запуске. */
  async remove(id) {
    const r = this.runs.get(id);
    if (!r) return;
    if (ACTIVE.includes(r.status)) throw new Error('Сначала остановите агента');
    // detached worktree плана (origin/<линия>) — наши, удаляем вместе с запуском
    for (const p of r.planRepos || []) {
      if (p.worktree && fs.existsSync(p.path)) await git(p.repoPath, ['worktree', 'remove', '--force', p.path]).catch(() => {});
    }
    for (const repo of [...r.repos, ...(r.formerRepos || [])]) {
      // чужой worktree (ветка была открыта в Claude Code / другом месте) не трогаем
      if (!repo.shared && fs.existsSync(repo.worktree)) await git(repo.repoPath, ['worktree', 'remove', '--force', repo.worktree]).catch(() => {});
    }
    // Пустые папки задачи (линии, план, папка задачи, папки сведённых чатов) убираем только внутри папок ThreadWork
    // (у ревью r.dir нет — там корень клона; у подключённой сессии cwd чужой)
    const roots = [store.getSettings().dev.worktreesDir, path.join(app.getPath('userData'), 'tasks'), path.join(app.getPath('userData'), 'plans')]
      .filter(Boolean).map((p) => path.resolve(p));
    const ours = (d) => roots.some((root) => path.resolve(d).startsWith(root + path.sep));
    if (r.task) {
      const dirs = [
        ...(r.lines || []).map((l) => this.lineRoot(r, l)), this.planRoot(r),
        ...[...r.repos, ...(r.formerRepos || [])].filter((x) => !x.shared).map((x) => path.dirname(x.worktree)),
        ...(r.planRepos || []).filter((p) => p.worktree).map((p) => path.dirname(p.path)),
        ...(r.formerDirs || []), r.dir, this.homeOf(r),
      ].filter(Boolean);
      for (const d of [...new Set(dirs.map((x) => path.resolve(x)))].sort((a, b) => b.length - a.length)) {
        if (ours(d)) { try { fs.rmdirSync(d); } catch { /* в папке остались файлы — не трогаем */ } }
      }
    } else if (r.dir && ours(r.dir)) {
      try { fs.rmdirSync(r.dir); } catch { /* в папке остались файлы — не трогаем */ }
    }
    // вложения из чата этого запуска (и сведённых в него чатов) — наша служебная папка, удаляем вместе с запуском
    for (const id of [r.id, ...(r.formerIds || [])]) {
      try { fs.rmSync(attachDir({ id }), { recursive: true, force: true }); } catch { /* не критично */ }
    }
    this.runs.delete(id);
    store.setState('runs', this.list());
    this.emit('removed', id);
  }
}

module.exports = { DevRunner };

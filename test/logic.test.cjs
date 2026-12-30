const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../electron/logic.cjs');
const P = require('../electron/prompt.cjs');

const note = (username, body, extra = {}) => ({ author: { username, name: username.toUpperCase() }, body, system: false, created_at: extra.at || '2026-12-10T10:00:00Z', ...extra });
const thread = (...notes) => ({ id: Math.random().toString(36).slice(2), notes });

test('extractKeys: заголовок, ветка в нижнем регистре, без ложных префиксов', () => {
  assert.deepEqual(L.extractKeys('NHQ-6979 TSYS Direct', 'nhq-6979-hq').sort(), ['NHQ-6979']);
  assert.deepEqual(L.extractKeys('NHQ-5981 and NHQ-6886 report').sort(), ['NHQ-5981', 'NHQ-6886']);
  assert.deepEqual(L.extractKeys('NHQ-7012-netevia-core'), ['NHQ-7012']);
  assert.deepEqual(L.extractKeys('no keys here'), []);
});

test('mapMrsToIssues: один MR на несколько задач и несколько MR на задачу', () => {
  const mrs = [
    { id: 1, title: 'NHQ-5981 TC 40, NHQ-6886 ISO filter', source_branch: 'NHQ-5981-hq' },
    { id: 2, title: 'NHQ-5981 tests', source_branch: 'NHQ-5981-hq' },
  ];
  const m = L.mapMrsToIssues(mrs);
  assert.equal(m['NHQ-5981'].length, 2);
  assert.equal(m['NHQ-6886'].length, 1);
});

test('shortRef', () => {
  assert.equal(L.shortRef({ references: { full: 'hq/clients/encytropci.client!3' } }), 'encytropci.client!3');
  assert.equal(L.projectPath({ references: { full: 'hq/hq.tests!334' } }), 'hq/hq.tests');
});

test('authorThreads: todo, waiting, общие заметки, боты, мои треды игнорируются', () => {
  const d = [
    thread(note('oleg', 'fix null', { resolvable: true, resolved: false })),
    thread(note('oleg', 'rename', { resolvable: true, resolved: false }), note('anna', 'done', { resolvable: true, resolved: false, at: '2026-12-11T00:00:00Z' })),
    thread(note('oleg', 'ok', { resolvable: true, resolved: true })),
    thread(note('GitLabDuo', 'consider async', { resolvable: true, resolved: false })),
    thread(note('anna', 'self note', { resolvable: true, resolved: false })),
    thread(note('denis', 'general question', { resolvable: false, at: '2026-12-11T12:00:00Z' })),
    thread(note('obuchynskyi', 'mr-review Summary: approve', { resolvable: false })),
  ];
  const a = L.authorThreads({ discussions: d, approvedBy: ['oleg'], lastCommitAt: '2026-12-12T00:00:00Z', me: 'anna', bots: ['GitLabDuo'] });
  assert.equal(a.state, 'todo');
  assert.equal(a.todo.length, 1);
  assert.equal(a.waiting.length, 1);
  assert.equal(a.general.length, 1);
  assert.equal(a.botOpen.length, 1);
  assert.equal(a.total, 3);
  assert.equal(a.commitAfterLastNote, true);
});

test('authorThreads: находки саморевью (mr-review от моего имени) считаются отдельно', () => {
  const d = [
    thread(note('anna', 'mr-review [major] Logger is injected wrong', { resolvable: true, resolved: false })),
    thread(note('anna', 'mr-review [minor] typo', { resolvable: true, resolved: true })),
    thread(note('anna', 'mr-review Summary (head abc): 1 major', { resolvable: false })),
    thread(note('anna', 'just my note', { resolvable: true, resolved: false })),
  ];
  const a = L.authorThreads({ discussions: d, me: 'anna', bots: [] });
  assert.equal(a.selfFindings.length, 1);
  assert.equal(a.selfFindings[0].severity, 'major');
  assert.equal(a.todo.length, 0);
});

test('authorThreads: Summary ревьюера без замечаний — ревью было, ждёт апрува (hq!968)', () => {
  const d = [
    thread(note('GitLabDuo', 'I finished my review and found nothing to comment on.', { resolvable: false })),
    thread(note('reviewer1', 'mr-review Summary (round 3, head b3e6b23bd5): 0 critical / 0 major / 0 minor / 0 trivial.', { resolvable: false })),
  ];
  const a = L.authorThreads({ discussions: d, approvedBy: [], me: 'anna', bots: ['GitLabDuo'] });
  assert.equal(a.state, 'clean');
  assert.equal(a.general.length, 0); // Summary — не вопрос, на который надо отвечать
  assert.deepEqual(a.reviewers, ['REVIEWER1']);
  assert.equal(L.authorThreads({ discussions: d, approvedBy: ['reviewer1'], me: 'anna', bots: ['GitLabDuo'] }).state, 'approved');
  // моя собственная Summary (саморевью) ревьюером не считается
  const own = [thread(note('anna', 'mr-review Summary (head x): 0 critical', { resolvable: false }))];
  assert.equal(L.authorThreads({ discussions: own, me: 'anna', bots: [] }).state, 'not_reviewed');
});

test('authorThreads: отвеченные замечания саморевью не ждут меня (NHQ-6383)', () => {
  const d = [
    thread(note('anna', 'mr-review [minor] super service', { resolvable: true, resolved: false }), note('anna', 'Done in fbc80fd964', { resolvable: true, resolved: false })),
    thread(note('anna', 'mr-review [major] MSTest V2', { resolvable: true, resolved: false })),
    // ответил кто-то другой — снова ждёт меня
    thread(note('anna', 'mr-review [minor] naming', { resolvable: true, resolved: false }), note('anna', 'fixed'), note('oleg', 'still wrong')),
  ];
  const a = L.authorThreads({ discussions: d, me: 'anna', bots: [] });
  assert.deepEqual(a.selfFindings.map((t) => t.severity), ['major', 'minor']);
  assert.equal(a.selfAnswered.length, 1);
});

test('authorThreads: общая заметка с моим более поздним ответом считается отвеченной', () => {
  const d = [
    thread(note('denis', 'question', { resolvable: false, at: '2026-12-10T00:00:00Z' })),
    thread(note('anna', 'answer', { resolvable: false, at: '2026-12-10T05:00:00Z' })),
  ];
  const a = L.authorThreads({ discussions: d, me: 'anna', bots: [] });
  assert.equal(a.general.length, 0);
  assert.equal(a.state, 'not_reviewed');
});

test('authorThreads: всё решено и есть апрув → approved; без апрува → resolved', () => {
  const d = [thread(note('oleg', 'x', { resolvable: true, resolved: true }))];
  assert.equal(L.authorThreads({ discussions: d, approvedBy: ['oleg'], me: 'anna' }).state, 'approved');
  assert.equal(L.authorThreads({ discussions: d, approvedBy: [], me: 'anna' }).state, 'resolved');
});

test('myReview: состояния по приоритету', () => {
  assert.equal(L.myReview({ discussions: [], me: 'anna' }).state, 'not_reviewed');

  const replied = [thread(note('anna', 'why?', { resolvable: true, resolved: false, at: '2026-12-09T00:00:00Z' }), note('ivan', 'because', { resolvable: true, resolved: false, at: '2026-12-10T00:00:00Z' }))];
  assert.equal(L.myReview({ discussions: replied, me: 'anna', lastCommitAt: '2026-12-08T00:00:00Z' }).state, 'author_replied');

  const waiting = [thread(note('anna', 'fix', { resolvable: true, resolved: false, at: '2026-12-09T00:00:00Z' }))];
  assert.equal(L.myReview({ discussions: waiting, me: 'anna', lastCommitAt: '2026-12-08T00:00:00Z' }).state, 'waiting_author');
  assert.equal(L.myReview({ discussions: waiting, me: 'anna', lastCommitAt: '2026-12-10T00:00:00Z' }).state, 'new_commits');

  const resolved = [thread(note('anna', 'fix', { resolvable: true, resolved: true, at: '2026-12-09T00:00:00Z' }))];
  assert.equal(L.myReview({ discussions: resolved, me: 'anna', lastCommitAt: '2026-12-08T00:00:00Z' }).state, 'resolved_not_approved');

  const appr = [{ username: 'anna', approvedAt: '2026-12-11T00:00:00Z' }];
  const r = L.myReview({ discussions: resolved, approvals: appr, me: 'anna', lastCommitAt: '2026-12-10T00:00:00Z' });
  assert.equal(r.state, 'approved');
  assert.equal(r.needsAction, false);
  // коммит после апрува, а GitLab апрув не сбросил → апрув стоит, только пометка
  const after = L.myReview({ discussions: resolved, approvals: appr, me: 'anna', lastCommitAt: '2026-12-12T00:00:00Z' });
  assert.equal(after.state, 'approved');
  assert.equal(after.commitsAfterApproval, true);
});

test('mrReviewStatus: Summary новее последнего коммита', () => {
  const d = [thread(note('anna', 'mr-review Summary (head abc): 0 critical', { at: '2026-12-10T10:00:00Z' })), thread(note('oleg', 'mr-review [minor] x', { at: '2026-12-11T00:00:00Z' }))];
  assert.equal(L.mrReviewStatus(d, '2026-12-09T00:00:00Z').current, true);
  assert.equal(L.mrReviewStatus(d, '2026-12-12T00:00:00Z').current, false);
  assert.equal(L.mrReviewStatus([], '2026-12-12T00:00:00Z').lastSummaryAt, null);
});

test('время коммита с поясом +04:00 сравнивается с UTC правильно (NHQ-7012)', () => {
  // коммит 13:42+04:00 = 09:42Z, апрув в 09:54Z — коммит раньше апрува, «новых коммитов» нет
  const appr = [{ username: 'anna', approvedAt: '2026-12-14T09:54:49.512Z' }];
  assert.equal(L.myReview({ discussions: [], approvals: appr, lastCommitAt: '2026-12-14T13:42:19.000+04:00', me: 'anna' }).state, 'approved');
  // а коммит 14:00+04:00 = 10:00Z — после апрува (апрув не сброшен — пометка)
  assert.equal(L.myReview({ discussions: [], approvals: appr, lastCommitAt: '2026-12-14T14:00:00.000+04:00', me: 'anna' }).commitsAfterApproval, true);
  assert.equal(L.myReview({ discussions: [], approvals: appr, lastCommitAt: '2026-12-14T13:42:19.000+04:00', me: 'anna' }).commitsAfterApproval, false);
  const d = [thread(note('anna', 'mr-review Summary (head x): ok', { at: '2026-12-14T09:50:00.000Z' }))];
  assert.equal(L.mrReviewStatus(d, '2026-12-14T13:42:19.000+04:00').current, true);
});

test('mergeBlockers', () => {
  assert.deepEqual(L.mergeBlockers({ has_conflicts: true, target_branch: 'dev', detailed_merge_status: 'conflict' }).map((b) => b.code), ['conflict']);
  assert.deepEqual(L.mergeBlockers({ has_conflicts: false, detailed_merge_status: 'need_rebase', target_branch: 'hq' }).map((b) => b.code), ['need_rebase']);
  assert.deepEqual(L.mergeBlockers({ draft: true, detailed_merge_status: 'draft_status' }).map((b) => b.code), ['draft']);
  assert.deepEqual(L.mergeBlockers({ detailed_merge_status: 'mergeable' }), []);
});

test('reviewLevel', () => {
  assert.equal(L.reviewLevel('Code Review Level 1'), 1);
  assert.equal(L.reviewLevel('Pending Review Level 2'), 2);
  assert.equal(L.reviewLevel('В работе'), null);
});

test('statusHints', () => {
  const mrOpen = { state: 'opened', authorUsername: 'anna', draft: false, blockers: [], approvedOk: false };
  assert.deepEqual(L.statusHints({ status: 'В работе', statusCategory: 'indeterminate', assignedToMe: true }, [mrOpen], 'anna').map((h) => h.code), ['needs_review_status']);
  const conflict = { ...mrOpen, approvedOk: true, blockers: [{ code: 'conflict' }] };
  assert.deepEqual(L.statusHints({ status: 'Ready to merge', assignedToMe: true }, [conflict], 'anna').map((h) => h.code), ['ready_but_conflict']);
  assert.deepEqual(L.statusHints({ status: 'Ready to merge', assignedToMe: true }, [mrOpen], 'anna').map((h) => h.code), ['ready_not_approved']);
  const ok = { ...mrOpen, approvedOk: true };
  assert.deepEqual(L.statusHints({ status: 'Code Review Level 1', assignedToMe: true }, [ok], 'anna').map((h) => h.code), ['all_approved']);
  assert.deepEqual(L.statusHints({ status: 'Code Review Level 1', assignedToMe: true }, [], 'anna').map((h) => h.code), ['review_without_mr']);
  assert.deepEqual(L.statusHints({ status: 'Ready for Testing Dev', assignedToMe: true }, [mrOpen], 'anna'), []);
});

test('timeProgress и форматирование', () => {
  const t = L.timeProgress({ originalEstimateSeconds: 4.5 * 3600, timeSpentSeconds: 30.75 * 3600 });
  assert.equal(t.over, true);
  assert.equal(t.percent, 100);
  assert.match(t.label, /\+26ч 15м/);
  assert.equal(L.timeProgress({ originalEstimateSeconds: 3600 * 4, timeSpentSeconds: 3600 }).percent, 25);
  assert.equal(L.timeProgress(null).label, 'нет оценки');
});

test('parseDuration', () => {
  assert.equal(L.parseDuration('1h 30m'), 5400);
  assert.equal(L.parseDuration('2ч 15м'), 8100);
  assert.equal(L.parseDuration('1d'), 8 * 3600);
  assert.equal(L.parseDuration('1.5'), 5400);
  assert.equal(L.parseDuration('abc'), 0);
});

test('parseStreamLine', () => {
  assert.equal(L.parseStreamLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }))[0].sessionId, 's1');
  const a = L.parseStreamLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Bash', input: { command: 'dotnet test' } }] } }));
  assert.deepEqual(a.map((x) => x.kind), ['text', 'tool']);
  assert.equal(a[1].text, '$ dotnet test');
  const r = L.parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', result: 'done', total_cost_usd: 0.5, session_id: 's1' }))[0];
  assert.equal(r.isError, false);
  assert.equal(r.costUsd, 0.5);
  assert.deepEqual(L.parseStreamLine(''), []);
  assert.equal(L.parseStreamLine('not json')[0].kind, 'raw');
});

test('parseStreamLine: инструменты для чата как в Claude — id, подпись, результат, субагент, сжатие', () => {
  const [t] = L.parseStreamLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'git submodule update --init', description: 'Initializing submodules' } }] } }));
  assert.equal(t.id, 'tu1');
  assert.equal(t.label, 'Initializing submodules');
  assert.equal(t.detail, 'git submodule update --init');
  assert.equal(t.text, '$ git submodule update --init');
  const [ok] = L.parseStreamLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'done' }] }] } }));
  assert.deepEqual([ok.kind, ok.id, ok.text], ['toolres', 'tu1', 'done']);
  const [bad] = L.parseStreamLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', is_error: true, content: 'boom' }] } }));
  assert.deepEqual([bad.kind, bad.id], ['error', 'tu2']);
  // субагент: вызовы помечены parent, его текст в чат не идёт
  const sub = L.parseStreamLine(JSON.stringify({ type: 'assistant', parent_tool_use_id: 'ag1', message: { content: [{ type: 'text', text: 'think' }, { type: 'tool_use', id: 's1', name: 'Read', input: { file_path: 'D:\\x\\a.cs' } }] } }));
  assert.equal(sub.length, 1);
  assert.equal(sub[0].parent, 'ag1');
  assert.equal(sub[0].label, 'Прочитал a.cs');
  assert.equal(L.parseStreamLine(JSON.stringify({ type: 'system', subtype: 'compact_boundary' }))[0].kind, 'compact');
});

test('toolEntry: MCP, правки с diff, план', () => {
  const m = L.toolEntry({ id: '1', name: 'mcp__atlassian__getJiraIssue', input: { issueIdOrKey: 'NHQ-1' } });
  assert.equal(m.label, 'Get jira issue');
  assert.equal(m.server, 'atlassian');
  assert.equal(L.toolEntry({ id: '2', name: 'mcp__af1bdb52-a0a0-4768-bcc4-0932d1bb6e4b__search', input: {} }).server, 'MCP');
  const e = L.toolEntry({ id: '3', name: 'Edit', input: { file_path: 'src/a.js', old_string: 'x', new_string: 'y\nz' } });
  assert.equal(e.label, 'Изменил a.js');
  assert.equal(e.diff, '-x\n+y\n+z');
  const p = L.toolEntry({ id: '4', name: 'TodoWrite', input: { todos: [{ content: 'A', status: 'completed', activeForm: 'Делаю A' }] } });
  assert.deepEqual(p.todos, [{ content: 'A', status: 'completed', active: 'Делаю A' }]);
});

test('sessionToLog: результаты инструментов не становятся моими сообщениями', () => {
  const text = [
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:00Z', message: { content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'x.js' } }] } }),
    JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'body' }] } }),
  ].join('\n');
  assert.deepEqual(L.sessionToLog(text).map((x) => x.kind), ['tool', 'toolres']);
});

test('chatview: группы со сводкой, результаты, план, живой статус', async () => {
  const V = await import('../src/chatview.mjs');
  assert.equal(V.plural(1, ['команда', 'команды', 'команд']), 'команда');
  assert.equal(V.plural(3, ['команда', 'команды', 'команд']), 'команды');
  assert.equal(V.plural(12, ['команда', 'команды', 'команд']), 'команд');
  const log = [
    { t: 1, kind: 'user', text: 'go' },
    { t: 2, kind: 'tool', id: 'b1', name: 'Bash', label: 'run', detail: 'ls' },
    { t: 3, kind: 'toolres', id: 'b1', text: 'a b' },
    { t: 4, kind: 'tool', id: 'b2', name: 'Bash', label: 'run2' },
    { t: 5, kind: 'tool', id: 'r1', name: 'Read', label: 'Прочитал a' },
    { t: 6, kind: 'error', id: 'r1', text: 'nope' },
    { t: 7, kind: 'tool', id: 'm1', name: 'mcp__atlassian__getJiraIssue', server: 'atlassian', label: 'Get' },
    { t: 8, kind: 'tool', id: 'td1', name: 'TodoWrite', todos: [{ content: 'A', status: 'pending' }] },
    { t: 9, kind: 'tool', id: 'td2', name: 'TodoWrite', todos: [{ content: 'A', status: 'in_progress' }] },
    { t: 10, kind: 'text', text: 'ok' },
    { t: 11, kind: 'tool', id: 'ag', name: 'Agent', label: 'Explore' },
    { t: 12, kind: 'tool', id: 'x', name: 'Grep', label: 'Поиск «q»', parent: 'ag' },
  ];
  const chat = V.buildChat(log);
  assert.deepEqual(chat.map((x) => x.type), ['user', 'act', 'plan', 'claude', 'act']);
  const g = chat[1];
  assert.equal(g.errors, 1);
  assert.equal(g.items[0].res.text, 'a b');
  assert.equal(V.groupSummary(g.items), 'Выполнено 2 команды, прочитал 1 файл, план обновлён, использовано: atlassian');
  assert.equal(chat[2].todos[0].status, 'in_progress');
  assert.equal(chat[4].items[0].children.length, 1);
  assert.deepEqual(V.liveStatus(log), { label: 'Explore · Поиск «q»', t: 11 });
  assert.equal(V.liveStatus(log.slice(0, 4)).label, 'run2');
  assert.equal(V.liveStatus(log.slice(0, 3)), null);
  // старые записи лога без имени и id
  assert.equal(V.groupSummary(V.buildChat([{ t: 1, kind: 'tool', text: '$ ls' }, { t: 2, kind: 'tool', text: 'Читает a' }])[0].items), 'Выполнена 1 команда, прочитал 1 файл');
});

test('branchName, lineForTarget, projectForIssue', () => {
  assert.equal(L.branchName('{key}-{line}', 'NHQ-6774', 'hq'), 'NHQ-6774-hq');
  const repo = { bases: { hq: 'hq', dev: 'main' } };
  assert.equal(L.lineForTarget(repo, 'main'), 'dev');
  assert.equal(L.lineForTarget(repo, 'release'), 'release');
  assert.equal(L.projectForIssue([{ jiraProject: 'NHQ' }], 'nhq-1').jiraProject, 'NHQ');
});

test('normalizeRepoUrl и submoduleProjects', () => {
  assert.equal(L.normalizeRepoUrl('https://git.netevia.dev/hq/hq.git'), 'hq/hq');
  assert.equal(L.normalizeRepoUrl('git@git.netevia.dev:hq/clients/RMQClient.git'), 'hq/clients/rmqclient');
  assert.equal(L.normalizeRepoUrl('ssh://git@git.netevia.dev:2222/hq/hq.tests'), 'hq/hq.tests');
  assert.equal(L.normalizeRepoUrl('hq/clients/hqpd.client'), 'hq/clients/hqpd.client');
  const gm = '[submodule "a"]\n\tpath = master/hq.tests\n\turl = https://git.netevia.dev/hq/hq.tests.git\n[submodule "b"]\n\turl = ../clients/fd.fiserv.client\n';
  assert.deepEqual(L.submoduleProjects(gm, 'hq/hq'), ['hq/hq.tests', 'hq/clients/fd.fiserv.client']);
});

test('dailyWindow: 7:00 по Майами, выходные и переход на летнее время', () => {
  const tz = 'America/New_York';
  // вт 15.12.2026 08:00 Майами (зимнее, UTC-5) = 13:00Z
  let w = L.dailyWindow(Date.parse('2026-12-15T13:00:00Z'), { tz });
  assert.equal(w.date, '2026-12-15');
  assert.equal(new Date(w.due).toISOString(), '2026-12-15T12:00:00.000Z');
  assert.equal(new Date(w.from).toISOString(), '2026-12-14T12:00:00.000Z');
  // пн 14.12.2026 → с пятницы 11.12
  w = L.dailyWindow(Date.parse('2026-12-14T13:00:00Z'), { tz });
  assert.equal(w.fromDate, '2026-12-11');
  assert.equal(new Date(w.from).toISOString(), '2026-12-11T12:00:00.000Z');
  // сб — не рабочий день
  assert.equal(L.dailyWindow(Date.parse('2026-12-19T13:00:00Z'), { tz }).isWorkday, false);
  // пн 9.03.2026 — после перехода на летнее (8.03): 7:00 = 11:00Z, а пятница 6.03 7:00 = 12:00Z
  w = L.dailyWindow(Date.parse('2026-03-09T14:00:00Z'), { tz });
  assert.equal(new Date(w.due).toISOString(), '2026-03-09T11:00:00.000Z');
  assert.equal(new Date(w.from).toISOString(), '2026-03-06T12:00:00.000Z');
  // поздно вечером по UTC — в Майами ещё прошлый день
  assert.equal(L.dailyWindow(Date.parse('2026-12-16T03:00:00Z'), { tz }).date, '2026-12-15');
});

test('dailyWindow: 7:00 AM EST — зимой совпадает с Майами, «EST круглый год» летом остаётся 12:00Z', () => {
  // декабрь: восточное время = EST, 7:00 = 12:00Z
  assert.equal(new Date(L.dailyWindow(Date.parse('2026-12-15T13:00:00Z'), { tz: 'America/New_York' }).due).toISOString(), '2026-12-15T12:00:00.000Z');
  // июль: Майами на EDT → 11:00Z, фиксированный EST → 12:00Z
  assert.equal(new Date(L.dailyWindow(Date.parse('2026-07-14T14:00:00Z'), { tz: 'America/New_York' }).due).toISOString(), '2026-07-14T11:00:00.000Z');
  assert.equal(new Date(L.dailyWindow(Date.parse('2026-07-14T14:00:00Z'), { tz: 'Etc/GMT+5' }).due).toISOString(), '2026-07-14T12:00:00.000Z');
  const name = (ts) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'short' }).formatToParts(new Date(ts)).find((x) => x.type === 'timeZoneName').value;
  assert.equal(name(Date.parse('2026-12-15T12:00:00Z')), 'EST');
  assert.equal(name(Date.parse('2026-07-14T11:00:00Z')), 'EDT');
});

test('myOpenThreads: только мои нерешённые треды', () => {
  const d = [
    thread(note('anna', 'mr-review [major] null check', { resolvable: true, resolved: false }), note('maxim', 'fixed in abc', { resolvable: true, resolved: false })),
    thread(note('anna', 'mr-review [minor] typo', { resolvable: true, resolved: true })),
    thread(note('oleg', 'not mine', { resolvable: true, resolved: false })),
    thread(note('anna', 'mr-review Summary (head x)', { resolvable: false })),
  ];
  const t = L.myOpenThreads(d, 'anna');
  assert.equal(t.length, 1);
  assert.equal(t[0].severity, 'major');
  assert.equal(t[0].authorReplied, true);
  assert.equal(t[0].lastBody, 'fixed in abc');
});

test('severityCounts: числа critical/major в отчёте и Summary', () => {
  assert.deepEqual(L.severityCounts('mr-review Summary (head x): 0 critical / 1 major / 4 minor / 2 trivial'), { critical: 0, major: 1 });
  assert.deepEqual(L.severityCounts('Опубликовано: **critical**: 2, major — 3'), { critical: 2, major: 3 });
  assert.deepEqual(L.severityCounts('Опубликовано замечание [major] про null и [major] про гонку'), { critical: 0, major: 2 });
  assert.deepEqual(L.severityCounts('1 критичное, 2 мажорных'), { critical: 1, major: 2 });
  assert.deepEqual(L.severityCounts('0 critical / 0 major / 3 minor. Вердикт: можно мержить'), { critical: 0, major: 0 });
  assert.deepEqual(L.severityCounts(''), { critical: 0, major: 0 });
});

test('approvalBlockers: мажорный баг без открытого треда — апрув не предлагаем', () => {
  const clean = [thread(note('anna', 'mr-review Summary (head x): 0 critical / 0 major / 1 minor', { resolvable: false }))];
  assert.deepEqual(L.approvalBlockers({ discussions: clean, me: 'anna', report: 'Опубликовано 1 minor. Вердикт: approve' }).reasons, []);
  // замечание ушло нерезолвабельной заметкой — открытых тредов нет, но Summary говорит про major
  const nonResolvable = [
    thread(note('anna', 'mr-review [major] NRE on empty list', { resolvable: false })),
    thread(note('anna', 'mr-review Summary (head x): 0 critical / 1 major', { resolvable: false })),
  ];
  const b = L.approvalBlockers({ discussions: nonResolvable, me: 'anna' });
  assert.equal(b.open.length, 0);
  assert.deepEqual(b.reasons, ['в Summary ревью: 1 major']);
  // Summary нет (не опубликовался), про major говорит только отчёт агента
  assert.deepEqual(L.approvalBlockers({ discussions: [], me: 'anna', report: 'Найдено: 1 critical, 0 major' }).reasons, ['в отчёте ревью: 1 critical']);
  // вердикт «нужны изменения»
  assert.deepEqual(L.approvalBlockers({ discussions: [], me: 'anna', report: 'Verdict: Request changes' }).reasons, ['вердикт ревью — нужны изменения']);
  // открытый major коллеги
  const other = [thread(note('oleg', 'mr-review [major] race', { resolvable: true, resolved: false }))];
  assert.deepEqual(L.approvalBlockers({ discussions: other, me: 'anna' }).reasons, ['не закрыто тредов critical/major от других ревьюеров: 1']);
  // мой открытый тред
  const mine = [thread(note('anna', 'mr-review [minor] typo', { resolvable: true, resolved: false }))];
  assert.deepEqual(L.approvalBlockers({ discussions: mine, me: 'anna' }).reasons, ['в GitLab не закрыто моих тредов: 1']);
  // берём последний Summary: прошлый раунд с major, новый — чистый
  const rounds = [
    thread(note('anna', 'mr-review Summary (head a): 1 major', { resolvable: false, at: '2026-12-10T10:00:00Z' })),
    thread(note('anna', 'mr-review Summary (round 2, head b): 0 critical / 0 major', { resolvable: false, at: '2026-12-11T10:00:00Z' })),
  ];
  assert.deepEqual(L.approvalBlockers({ discussions: rounds, me: 'anna' }).reasons, []);
});

test('parseUsage: ответ /usage', () => {
  const t = 'You are currently using your subscription to power your Claude Code usage\n\nCurrent session: 37% used · resets Dec 14, 3:30pm (Europe/Kyiv)\nCurrent week (all models): 8% used · resets Dec 19, 2pm (Europe/Kyiv)\nCurrent week (Fable): 0% used · resets Dec 19, 2pm (Europe/Kyiv)\n\nWhat\'s contributing to your limits usage?\nLast 24h · 521 requests';
  const u = L.parseUsage(t);
  assert.deepEqual(u.limits.map((x) => [x.key, x.used, x.left]), [['session', 37, 63], ['week', 8, 92], ['week:fable', 0, 100]]);
  assert.equal(u.limits[0].label, 'Сессия (5 ч)');
  assert.equal(u.limits[0].resets, 'Dec 14, 3:30pm (Europe/Kyiv)');
  assert.equal(u.limits[2].label, 'Неделя, Fable');
  assert.match(u.details, /Last 24h/);
  assert.deepEqual(L.parseUsage('нет данных').limits, []);
});

test('parseUsage: формат Claude Code 2.1.347 (время сессии между used и resets)', () => {
  const t = 'You are currently using your subscription to power your Claude Code usage\n\nCurrent session: 67% used · 3h 42m of 5h · resets Dec 15, 8pm (Europe/Kyiv)\nCurrent week (all models): 38% used · day 4 of 7 · resets Dec 19, 2pm (Europe/Kyiv)\nCurrent week (Fable): 0% used · resets Dec 19, 2pm (Europe/Kyiv)\n\nWhat\'s contributing to your usage?\nLast 24h · 2934 requests';
  const u = L.parseUsage(t);
  assert.deepEqual(u.limits.map((x) => [x.key, x.used, x.resets]), [['session', 67, 'Dec 15, 8pm (Europe/Kyiv)'], ['week', 38, 'Dec 19, 2pm (Europe/Kyiv)'], ['week:fable', 0, 'Dec 19, 2pm (Europe/Kyiv)']]);
  assert.match(u.details, /Last 24h/);
});

test('NEUTRAL_NOTE: обращение к разработчику без рода', () => {
  assert.match(L.NEUTRAL_NOTE, /gender-neutral/);
  assert.ok(!/%|\n|"/.test(L.NEUTRAL_NOTE)); // одной строкой через cmd.exe
  assert.equal(L.byGender, undefined);
  assert.equal(L.genderNote, undefined);
});

test('parsePlan: волны, конфликты, пропущенные задачи', () => {
  const t = 'Вот план:\n```json\n{"waves":[{"tasks":["NHQ-1","nhq-2"],"reason":"разные модули"},{"tasks":["NHQ-3","NHQ-1"],"reason":"после NHQ-1"}],'
    + '"tasks":{"NHQ-1":{"summary":"валидация","areas":["Fees"],"size":"M"}},"conflicts":[{"tasks":["NHQ-1","NHQ-3"],"reason":"оба меняют FeesService"}],"notes":"ok"}\n```';
  const p = L.parsePlan(t, ['NHQ-1', 'NHQ-2', 'NHQ-3', 'NHQ-4']);
  assert.deepEqual(p.waves.map((w) => w.tasks), [['NHQ-1', 'NHQ-2'], ['NHQ-3'], ['NHQ-4']]); // дубль NHQ-1 убран, NHQ-4 добавлен
  assert.equal(p.conflicts[0].reason, 'оба меняют FeesService');
  assert.deepEqual(p.tasks['NHQ-1'].areas, ['Fees']);
  assert.throws(() => L.parsePlan('без json', ['NHQ-1']), /JSON/);
});

test('parsePlan: уровень, модель и вопросы по задаче', () => {
  const p = L.parsePlan('{"waves":[{"tasks":["NHQ-1","NHQ-2"]}],"tasks":{"NHQ-1":{"level":"l3","model":"Opus","questions":["Какой вариант выбрал бизнес?",""]},"NHQ-2":{"model":"gpt"}}}', ['NHQ-1', 'NHQ-2']);
  assert.equal(p.tasks['NHQ-1'].level, 'L3');
  assert.equal(p.tasks['NHQ-1'].model, 'opus');
  assert.deepEqual(p.tasks['NHQ-1'].questions, ['Какой вариант выбрал бизнес?']);
  assert.equal(p.tasks['NHQ-2'].model, ''); // неизвестная модель отброшена
});

test('parseFindings: новые замечания на решение человеку', () => {
  const t = 'Перепроверила 3 прежних треда.\n```json\n{"findings":[{"severity":"Major","file":"A.cs","line":"12","title":"null check","body":"mr-review [major] …"},{"severity":"minor","title":""}]}\n```';
  const f = L.parseFindings(t);
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].severity, f[0].file, f[0].line], ['major', 'A.cs', 12]);
  assert.deepEqual(L.parseFindings('```json\n{"findings":[]}\n```'), []);
  assert.equal(L.parseFindings('обычный отчёт без блока'), null);
});

test('pickInProgress: переходы NHQ-6774 из Jira', () => {
  const list = [
    { id: '4', name: 'Ход запуска', to: 'В работе', toCategory: 'indeterminate' },
    { id: '2', name: 'Закрыть задачу', to: 'Закрыто', toCategory: 'done' },
    { id: '16', name: 'Ready to merge', to: 'Ready to merge', toCategory: 'new' },
    { id: '751', name: 'Merge to Dev', to: 'Ready for Testing Dev', toCategory: 'new' },
  ];
  assert.equal(L.pickInProgress(list).id, '4');
  assert.equal(L.pickInProgress([{ id: '9', to: 'Code Review Level 1', toCategory: 'indeterminate' }]), null);
});

test('parseQuestions', () => {
  const t = 'Исправлено 3 замечания.\n\nQUESTION: Оставить ли старый формат даты в экспорте?\n- QUESTION: Нужен ли индекс на Fees.MID?\n**QUESTION:** третий';
  assert.deepEqual(L.parseQuestions(t), ['Оставить ли старый формат даты в экспорте?', 'Нужен ли индекс на Fees.MID?', 'третий']);
  assert.deepEqual(L.parseQuestions('никаких вопросов'), []);
});

test('parseComponents: последняя строка COMPONENTS, только известные имена', () => {
  const av = ['Netevia HQ', 'HQ API', 'HQ Scheduler', 'No deploy'];
  assert.equal(L.parseComponents('нет строки', av), null);
  assert.deepEqual(L.parseComponents('COMPONENTS: старое\nОтчёт\n**COMPONENTS:** `netevia hq`; HQ API, Неизвестный; HQ API', av), ['Netevia HQ', 'HQ API']);
  assert.deepEqual(L.parseComponents('- COMPONENTS: «No deploy»', av), ['No deploy']);
  assert.deepEqual(L.parseComponents('COMPONENTS:', av), []);
});

test('planComponents: только добавляем, No deploy не вместе с другими', () => {
  assert.deepEqual(L.planComponents([], ['HQ API']), { add: ['HQ API'], remove: [] });
  assert.deepEqual(L.planComponents(['HQ API'], ['HQ API', 'Netevia HQ']), { add: ['Netevia HQ'], remove: [] });
  assert.deepEqual(L.planComponents(['HQ Scheduler'], ['HQ API']), { add: ['HQ API'], remove: [] });
  assert.deepEqual(L.planComponents(['No deploy'], ['HQ API']), { add: ['HQ API'], remove: ['No deploy'] });
  assert.deepEqual(L.planComponents([], ['No deploy']), { add: ['No deploy'], remove: [] });
  assert.deepEqual(L.planComponents(['HQ API'], ['No deploy']), { add: [], remove: [] });
  assert.deepEqual(L.planComponents(['HQ API'], ['HQ API', 'No deploy']), { add: [], remove: [] });
  assert.deepEqual(L.planComponents([], []), { add: [], remove: [] });
});

test('componentsSection и componentsPickPrompt', () => {
  const list = [{ name: 'Netevia HQ', description: 'Netevia HQ (Production)' }, { name: 'No deploy' }];
  const s = P.componentsSection(list);
  assert.match(s, /COMPONENTS: /);
  assert.match(s, /- Netevia HQ — Netevia HQ \(Production\)/);
  assert.equal(P.componentsSection([]), '');
  const p = P.componentsPickPrompt({ key: 'NHQ-1', summary: 'Тест', files: ['hq/master/MiddleWare/a.cs'], components: list });
  assert.match(p, /NHQ-1/);
  assert.match(p, /MiddleWare\/a\.cs/);
  assert.match(p, /COMPONENTS: /);
});

test('quoteCmdArg', () => {
  assert.equal(L.quoteCmdArg('stream-json'), 'stream-json');
  assert.equal(L.quoteCmdArg('Bash(git:*),Bash(npm:*)'), '"Bash(git:*),Bash(npm:*)"');
  assert.equal(L.quoteCmdArg('a "b"'), '"a ""b"""');
});

test('промпты содержат ключевые инструкции', () => {
  const issue = { key: 'NHQ-1', fields: { summary: 'Fix it', description: 'desc', status: { name: 'Открыть' } } };
  const repos = [{ name: 'hq', gitlab: 'hq/hq', branch: 'NHQ-1-hq', base: 'hq' }, { name: 'hq.tests', gitlab: 'hq/hq.tests', branch: 'NHQ-1-hq', base: 'hq', testCommand: 'dotnet test' }];
  const t = P.taskPrompt({ issue, line: 'hq', repos, dev: {}, skill: '# threadwork-develop\nStep 8 — push and merge request', answers: '- Вопрос: вариант?\n  Ответ: warning', model: 'opus' });
  assert.match(t, /NHQ-1: Fix it/);
  assert.match(t, /`hq\.tests\/`.*dotnet test/);
  assert.match(t, /skill `threadwork-develop`/);
  assert.match(t, /Step 8 — push and merge request/);
  assert.match(t, /Ответы разработчика[\s\S]*Ответ: warning/);
  assert.match(t, /выбрана анализом задач: opus/);
  // без файла skill — краткая инструкция с MR и правилом вопросов
  assert.match(P.taskPrompt({ issue, line: 'hq', repos, dev: {} }), /glab mr create[\s\S]*QUESTION: /);
  const c = P.conflictPrompt({ key: 'NHQ-1', mr: { ref: 'hq!1', source_branch: 'NHQ-1-hq', target_branch: 'dev' }, repo: { name: 'hq' } });
  assert.match(c, /git merge origin\/dev/);
  // хук GitLab: коммит должен начинаться с ключа задачи — «Merge origin/hq into …» отклонялся при push
  assert.equal(P.mergeCommitMsg('NHQ-1', { target_branch: 'dev', source_branch: 'NHQ-1-hq' }), "NHQ-1 Merge branch 'dev' into NHQ-1-hq");
  assert.ok(c.includes("`NHQ-1 Merge branch 'dev' into NHQ-1-hq`"));
  // тот же шаблон, что у pre-receive хука hq/hq
  assert.match(P.mergeCommitMsg('NHQ-6940', { target_branch: 'hq', source_branch: 'NHQ-6940-hq' }), /(^(NHQ|SAM|PG|NB)-\d+.+|^Merge.+(branch|tag).+into.+|^Revert.+)/m);
  assert.ok(P.reviewFixPrompt({ key: 'NHQ-1', host: 'git.x', me: 'me', items: [{ mr: { ref: 'hq!1', target_branch: 'dev', source_branch: 'NHQ-1-hq' }, repo: { name: 'hq' }, threads: [], conflict: true }] }).includes("NHQ-1 Merge branch 'dev' into NHQ-1-hq"));
  const th = P.threadsPrompt({ key: 'NHQ-1', mr: { ref: 'hq!1', source_branch: 'b' }, repo: { name: 'hq' }, threads: [{ authorName: 'Duo', body: 'use async', file: 'a.cs', line: 3 }] });
  assert.match(th, /a\.cs:3/);
  assert.match(th, /> use async/);
});

test('isTestCommand: команды с тестами', () => {
  for (const c of ['dotnet test', 'cd hq && dotnet test --no-build', 'npm test', 'npm.cmd run test', 'npx vitest run', 'pytest -q', 'node --test test/']) assert.equal(L.isTestCommand(c), true, c);
  for (const c of ['dotnet build', 'git status', 'npm install', 'cat latest.txt', 'grep -r test src']) assert.equal(L.isTestCommand(c), false, c);
});

const tool = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const res = (id) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });

test('createActivityClock: research до первой правки, тесты отдельно', () => {
  const c = L.createActivityClock('development', { researchFirst: true, splitTesting: true }, 0);
  c.onEvent(tool('a', 'Read', { file_path: 'x' }), 1000);
  c.onEvent(tool('b', 'Edit', { file_path: 'x' }), 10 * 60000); // 10 мин разведки
  c.onEvent(tool('t', 'Bash', { command: 'dotnet test' }), 20 * 60000);
  c.onEvent(res('t'), 25 * 60000); // 5 мин тестов
  const acc = c.finish(30 * 60000);
  assert.deepEqual(acc, { research: 10 * 60000, development: 15 * 60000, testing: 5 * 60000 });
});

test('createActivityClock: ревью целиком в Code review', () => {
  const c = L.createActivityClock('review', {}, 0);
  c.onEvent(tool('t', 'Bash', { command: 'dotnet test' }), 1000);
  c.onEvent(res('t'), 2000);
  assert.deepEqual(c.finish(60000), { review: 60000 });
});

test('createActivityClock: незавершённый тест считается до конца запуска', () => {
  const c = L.createActivityClock('development', { splitTesting: true }, 0);
  c.onEvent(tool('t', 'Bash', { command: 'npm test' }), 40000);
  assert.deepEqual(c.finish(60000), { development: 40000, testing: 20000 });
});

test('matchClaudeAttribute: значения Claude AI в атрибуте Tempo', () => {
  const attrs = [
    { key: '_Other_', type: 'INPUT_FIELD' },
    { key: '_Activity_', name: 'Activity', type: 'STATIC_LIST', values: ['ClaudeAIResearch', 'ClaudeAICodereview', 'ClaudeAIDevelopment', 'Research', 'Testing'],
      names: { ClaudeAIResearch: 'Claude AI Research', ClaudeAICodereview: 'Claude AI Code review', ClaudeAIDevelopment: 'Claude AI Development', Research: 'Research', Testing: 'Testing' } },
  ];
  const m = L.matchClaudeAttribute(attrs);
  assert.equal(m.key, '_Activity_');
  assert.deepEqual(m.values, { research: 'ClaudeAIResearch', review: 'ClaudeAICodereview', development: 'ClaudeAIDevelopment' });
  assert.deepEqual(m.missing, ['Claude AI Testing']); // «Testing» без Claude AI не подходит
  assert.equal(L.matchClaudeAttribute([{ key: 'x', type: 'STATIC_LIST', values: ['Research'] }]), null);

  // ручное списание: виды Claude, потом остальные значения того же атрибута
  assert.deepEqual(L.activityChoices(m), [
    { activity: 'research', label: 'Claude AI Research' },
    { activity: 'review', label: 'Claude AI Code review' },
    { activity: 'development', label: 'Claude AI Development' },
    { activity: 'attr:Research', label: 'Research' },
    { activity: 'attr:Testing', label: 'Testing' },
  ]);
  assert.equal(L.activityChoices(null).length, 4);
  assert.equal(L.activityValue(m, 'development'), 'ClaudeAIDevelopment');
  assert.equal(L.activityValue(m, 'testing'), null); // в Tempo нет
  assert.equal(L.activityValue(m, 'attr:Testing'), 'Testing');
  assert.equal(L.activityValue(m, 'attr:Meeting'), null); // нет в атрибуте
  assert.equal(L.activityValue(m, 'fill'), null);
});

test('findMergeableWorklog / mergedWorklogBody: дописать время в свою запись за дату с тем же видом работы', () => {
  const dev = { values: [{ key: '_Activity_', value: 'ClaudeAIDevelopment' }] };
  const w = (id, o = {}) => ({ tempoWorklogId: id, issue: { id: 101 }, author: { accountId: 'me' }, startDate: '2026-12-16', startTime: '10:00:00',
    timeSpentSeconds: 1800, billableSeconds: 1800, description: 'ревью', attributes: dev, ...o });
  const q = { issueId: '101', accountId: 'me', date: '2026-12-16', attrKey: '_Activity_', value: 'ClaudeAIDevelopment' };
  const list = [
    w(1, { attributes: { values: [{ key: '_Activity_', value: 'ClaudeAITesting' }] } }), // другой вид работы
    w(2, { startDate: '2026-12-15' }), // другая дата
    w(3, { author: { accountId: 'other' } }), // чужая запись
    w(4, { attributes: { values: [] } }), // без вида работы
    w(5),
  ];
  assert.equal(L.findMergeableWorklog(list, q).tempoWorklogId, 5);
  assert.equal(L.findMergeableWorklog(list.slice(0, 4), q), null);
  const b = L.mergedWorklogBody(w(5, { attributes: { values: [...dev.values, { key: '_Other_', value: 'x' }] } }), { seconds: 600, description: 'тесты' });
  assert.deepEqual(b, { issueId: 101, authorAccountId: 'me', timeSpentSeconds: 2400, startDate: '2026-12-16', startTime: '10:00:00',
    description: 'ревью\nтесты', attributes: [{ key: '_Activity_', value: 'ClaudeAIDevelopment' }, { key: '_Other_', value: 'x' }] });
  assert.equal(L.mergedWorklogBody(w(5), { seconds: 60, description: 'ревью' }).description, 'ревью'); // тот же комментарий не дублируется
  assert.equal(L.mergedWorklogBody(w(5, { billableSeconds: 0 }), { seconds: 60 }).billableSeconds, 60);
});

test('updateContext: заполнение контекста по usage основного агента и окну из result', () => {
  let c = L.updateContext(null, { type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
  assert.equal(c.window, 200000);
  c = L.updateContext(c, { type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 80000, cache_creation_input_tokens: 9990, output_tokens: 10000 } } });
  assert.equal(c.tokens, 100000);
  assert.equal(c.pct, 50);
  // ответы субагента не считаются
  c = L.updateContext(c, { type: 'assistant', parent_tool_use_id: 't1', message: { usage: { input_tokens: 190000 } } });
  assert.equal(c.tokens, 100000);
  c = L.updateContext(c, { type: 'result', modelUsage: { 'claude-opus-5-5': { contextWindow: 1000000 } } });
  assert.equal(c.window, 1000000);
  assert.equal(c.pct, 10);
  assert.equal(L.updateContext(null, { type: 'system', subtype: 'init', model: 'opus[1m]' }).window, 1000000);
});

test('updateContext: проценты от порога autoCompactWindow, если он меньше окна модели', () => {
  let c = L.updateContext(null, { type: 'system', subtype: 'init', model: 'opus[1m]' }, 200000);
  assert.equal(c.modelWindow, 1000000);
  assert.equal(c.window, 200000);
  assert.equal(c.compactWindow, 200000);
  c = L.updateContext(c, { type: 'assistant', message: { usage: { input_tokens: 151000 } } }, 200000);
  assert.equal(c.pct, 76);
  // без порога — снова от окна модели (а не от прошлого урезанного window)
  c = L.updateContext(c, { type: 'assistant', message: { usage: { input_tokens: 151000 } } });
  assert.equal(c.window, 1000000);
  assert.equal(c.pct, 15);
  assert.equal(c.compactWindow, undefined);
  // порог больше окна модели — ничего не меняет
  assert.equal(L.updateContext(null, { type: 'system', subtype: 'init', model: 'claude-opus-5-5' }, 500000).window, 200000);
  const st = L.sessionStats(JSON.stringify({ type: 'assistant', message: { model: 'opus[1m]', usage: { input_tokens: 300000 } } }), 400000);
  assert.equal(st.context.window, 400000);
  assert.equal(st.context.pct, 75);
});

test('stripServiceNotices: служебные уведомления MCP не попадают в отчёт', () => {
  const notice = 'Your Atlassian connection is using a deprecated V1 endpoint. If you use the official Atlassian connector, remove it and add it again. If you configured a custom connector, update or recreate it using https://mcp.atlassian.com/v2/mcp, then authorize the connection.';
  const text = `Ссылки: https://git.netevia.dev/hq/hq/-/merge_requests/1016\n\n${notice}`;
  assert.equal(L.stripServiceNotices(text), 'Ссылки: https://git.netevia.dev/hq/hq/-/merge_requests/1016');
  assert.equal(L.stripServiceNotices('обычный текст\n\nвторой абзац'), 'обычный текст\n\nвторой абзац');
  const res = L.parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', result: `Итог\n\n${notice}` }));
  assert.equal(res[0].text, 'Итог');
  assert.deepEqual(L.parseStreamLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: notice }] } })), []);
});

test('splitToolList: правила с пробелами внутри скобок не режутся', () => {
  assert.deepEqual(L.splitToolList('Bash(glab mr view:*),Bash(git -c protocol.file.allow=always submodule:*), Read Grep,Read'),
    ['Bash(glab mr view:*)', 'Bash(git -c protocol.file.allow=always submodule:*)', 'Read', 'Grep']);
  assert.deepEqual(L.splitToolList(''), []);
});

test('REVIEW_NOTES: сабмодули с file-транспортом и запрет служебных уведомлений', () => {
  assert.match(P.REVIEW_NOTES, /git -c protocol\.file\.allow=always submodule update --init/);
  assert.match(P.REVIEW_NOTES, /deprecated V1 endpoint/);
});

test('sessionMeta / sessionIssueKey / sessionToLog: файл сессии Claude Code', () => {
  const text = [
    JSON.stringify({ type: 'queue-operation' }),
    JSON.stringify({ type: 'user', isSidechain: false, sessionId: 's1', cwd: 'D:\\source\\repos\\SalesCentral\\master\\.claude\\worktrees\\nhq-7001-hq', gitBranch: 'claude/nhq-7001-hq', timestamp: '2026-12-09T17:16:22Z', message: { content: '<system-reminder>служебное</system-reminder>' } }),
    JSON.stringify({ type: 'user', sessionId: 's1', cwd: 'x', timestamp: '2026-12-09T17:16:23Z', message: { content: [{ type: 'text', text: 'Сделай OFAC скан' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T17:16:30Z', message: { content: [{ type: 'text', text: 'Смотрю код' }, { type: 'tool_use', name: 'Bash', input: { command: 'git status' } }] } }),
    JSON.stringify({ type: 'user', timestamp: '2026-12-09T17:16:31Z', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'субагент' }] } }),
    JSON.stringify({ type: 'custom-title', customTitle: 'NHQ-7001 OFAC' }),
  ].join('\n');
  const m = L.sessionMeta(text);
  assert.equal(m.sessionId, 's1');
  assert.equal(m.cwd, 'D:\\source\\repos\\SalesCentral\\master\\.claude\\worktrees\\nhq-7001-hq');
  assert.equal(m.title, 'NHQ-7001 OFAC');
  assert.equal(m.firstPrompt, 'Сделай OFAC скан');
  assert.equal(m.userTurns, 1);
  assert.equal(L.sessionIssueKey({ title: '', gitBranch: 'claude/nhq-7001-hq' }, ['NHQ']), 'NHQ-7001');
  assert.equal(L.sessionIssueKey({ title: 'нет ключа' }, ['NHQ']), '');
  const log = L.sessionToLog(text);
  assert.deepEqual(log.map((e) => e.kind), ['user', 'text', 'tool', 'toolres']); // результат инструмента — в чате у своей строки, не моё сообщение
  assert.equal(log[2].text, '$ git status');
  assert.ok(L.isUnder('d:/Source/Repos/SalesCentral/master', ['D:\\source\\repos\\SalesCentral']));
  assert.ok(!L.isUnder('D:\\source\\repos\\SalesCentralX', ['D:\\source\\repos\\SalesCentral']));
});

test('sessionStats: контекст, стоимость и время из файла сессии; окно 1M при контексте больше 200k', () => {
  const text = [
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 2, cache_read_input_tokens: 500000, output_tokens: 1000 } } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { usage: { input_tokens: 900000 } } }),
    JSON.stringify({ type: 'cost-state', totalCostUSD: 12.5, totalAPIDuration: 60000, totalToolDuration: 30000 }),
  ].join('\n');
  const st = L.sessionStats(text);
  assert.equal(st.context.tokens, 501002);
  assert.equal(st.context.window, 1000000);
  assert.equal(st.context.model, 'claude-opus-5-5');
  assert.equal(st.costUsd, 12.5);
  assert.equal(st.agentMs, 90000);
  assert.equal(L.sessionStats('').context, null);
});

test('replyDoneAt: итог есть, процесс ждёт фоновую команду', () => {
  assert.equal(L.replyDoneAt(null, { type: 'result' }, { running: {} }, 5), 5);
  assert.equal(L.replyDoneAt(5, { type: 'system' }, { running: {} }, 9), 5);
  assert.equal(L.replyDoneAt(5, { type: 'assistant' }, { running: {} }, 9), null);
  assert.equal(L.replyDoneAt(5, { type: 'user' }, { running: {} }, 9), null);
  assert.equal(L.replyDoneAt(null, { type: 'result' }, { running: { t1: {} } }, 5), null);
});

test('updateAgents: обычный и фоновый агент, действия внутри агента', () => {
  let a = L.updateAgents(null, { type: 'assistant', message: { content: [
    { type: 'tool_use', id: 't1', name: 'Agent', input: { description: 'Review hq!971', subagent_type: 'general-purpose', run_in_background: true } },
    { type: 'tool_use', id: 't2', name: 'Task', input: { description: 'Find usages', subagent_type: 'Explore' } },
  ] } }, 1000);
  assert.equal(Object.keys(a.running).length, 2);
  a = L.updateAgents(a, { type: 'assistant', parent_tool_use_id: 't2', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'Foo' } }] } });
  assert.match(a.running.t2.last, /Foo/);
  a = L.updateAgents(a, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] } });
  assert.equal(a.running.t1.bg, true);
  a = L.updateAgents(a, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'found 3' }] } });
  assert.deepEqual(Object.keys(a.running), ['t1']);
  assert.equal(a.finished, 1);
  a = L.updateAgents(a, { type: 'user', message: { content: '<task-notification>\n<task-id>x</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>\n</task-notification>' } });
  assert.equal(Object.keys(a.running).length, 0);
  assert.equal(a.finished, 2);
});

test('reviewFixPrompt: свои треды саморевью резолвить, чужие — нет', () => {
  const mr = { projectPath: 'hq/hq', iid: 1, ref: 'hq!1', url: 'u', source_branch: 'a', target_branch: 'b' };
  const txt = P.reviewFixPrompt({ key: 'NHQ-1', host: 'git.x', me: 'apavlova', items: [{ mr, repo: { name: 'hq' }, threads: [
    { id: 'd1', authorName: 'Anna', authorUsername: 'apavlova', body: 'mr-review [minor] x' },
    { id: 'd2', authorName: 'Anna', authorUsername: 'apavlova', body: 'mr-review [minor] y', answered: true },
    { id: 'd3', authorName: 'Bob', authorUsername: 'bob', body: 'fix this' },
  ] }] });
  assert.match(txt, /d1` · Anna · МОЁ замечание \(саморевью\) — после исправления резолвь/);
  assert.match(txt, /d2` · Anna · МОЁ замечание \(саморевью\), уже отвечено/);
  assert.doesNotMatch(txt, /d3` · Bob · МОЁ/);
  assert.match(txt, /resolved=true/);
});

test('reviewFixPrompt: ревьюер оставил тред открытым — короткое подтверждение, без правок кода', () => {
  const mr = { projectPath: 'hq/clients/fd.fiserv.client', iid: 36, ref: 'fd.fiserv.client!36', url: 'u', source_branch: 'a', target_branch: 'main' };
  const txt = P.reviewFixPrompt({ key: 'NHQ-6770', host: 'git.x', me: 'apavlova', items: [{ mr, repo: { name: 'fd.fiserv.client' }, threads: [
    { id: 'c9', authorName: 'Oleksandr', authorUsername: 'obuchynskyi', body: 'mr-review [major] posAuthentication', lastAuthorName: 'Oleksandr', lastBody: 'Keeping this open as the tracking anchor' },
  ] }] });
  assert.match(txt, /оставляет тред открытым до внешнего события/);
  assert.match(txt, /всё равно ответь одной короткой строкой/);
  assert.match(txt, /Keeping this open as the tracking anchor/);
});

test('threadsPrompt: Duo — ответить и резолвить; полный путь worktree', () => {
  const mr = { projectPath: 'hq/hq', iid: 2, ref: 'hq!2', url: 'u', source_branch: 'a', target_branch: 'b' };
  const txt = P.threadsPrompt({ key: 'NHQ-2', mr, repo: { name: 'hq', worktree: 'D:\\wt\\nhq-2' }, host: 'git.x', me: 'apavlova', threads: [
    { id: 'd9', authorName: 'GitLabDuo', authorUsername: 'GitLabDuo', body: 'title may not show', bot: true },
  ] });
  assert.match(txt, /d9` · GitLabDuo · замечание GitLab Duo — ответь и резолвь тред/);
  assert.match(txt, /полный путь `D:\/wt\/nhq-2`/);
  assert.match(txt, /git push/);
});

test('wallClockTime: параллельные процессы — время по часам, пропорции видов сохраняются', () => {
  // два ревью по 10 мин, идут одновременно со сдвигом 2 мин → по часам 12 мин
  const m = 60000;
  const w = L.wallClockTime([
    { acc: { review: 10 * m }, start: 0, end: 10 * m },
    { acc: { review: 8 * m, testing: 2 * m }, start: 2 * m, end: 12 * m },
  ]);
  assert.equal(w.wallMs, 12 * m);
  assert.equal(w.acc.review + w.acc.testing, 12 * m);
  assert.equal(Math.round(w.acc.testing / m * 10), 12); // 2/20 от 12 мин = 1.2 мин
  // последовательные процессы не урезаются
  const s = L.wallClockTime([{ acc: { review: 5 * m }, start: 0, end: 5 * m }, { acc: { review: 5 * m }, start: 6 * m, end: 11 * m }]);
  assert.equal(s.acc.review, 10 * m);
  assert.deepEqual(L.wallClockTime([]).acc, {});
});

test('effortFor: env, then per-model, then global setting', () => {
  const { effortFor } = require('../electron/logic.cjs');
  const cc = { effortLevel: 'high', modelSettings: { 'claude-opus-5-5': { effortLevel: 'medium' } } };
  assert.equal(effortFor(cc, 'claude-opus-5[1m]'), 'high');
  assert.equal(effortFor(cc, 'claude-opus-5-5[1m]'), 'medium');
  assert.equal(effortFor(cc, 'claude-opus-5', { CLAUDE_CODE_EFFORT_LEVEL: 'low' }), 'low');
  assert.equal(effortFor({}, 'x'), '');
});

test('lastEffort and sessionStats read effort of the main session', () => {
  const { lastEffort, sessionStats } = require('../electron/logic.cjs');
  const lines = [
    JSON.stringify({ type: 'assistant', effort: 'high', message: { model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 5 } } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, effort: 'low', message: { usage: { input_tokens: 1 } } }),
  ].join('\n');
  assert.equal(lastEffort(lines), 'high');
  assert.equal(sessionStats(lines).context.effort, 'high');
});

test('modelCatalog: newest of each family first, the rest as other models', () => {
  const { modelCatalog } = require('../electron/logic.cjs');
  const c = modelCatalog({ additionalModelCostsCache: { 'claude-opus-5-5': {}, 'claude-opus-5': {}, 'claude-sonnet-5-5': {}, 'claude-haiku-4-5-20251001': {}, 'claude-haiku-5-5': {}, 'claude-fable-5-2': {}, 'claude-fable-5-1': {} },
    additionalModelOptionsCache: [{ value: 'cc-update-required-1', disabled: true }] }, { model: 'opus[1m]', effortLevel: 'high' });
  assert.deepEqual(c.main.map((m) => m.label), ['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5']);
  assert.deepEqual(c.other.map((m) => m.label), ['Fable 5.1', 'Opus 5', 'Haiku 4.5']);
  assert.equal(c.defaultModel, 'opus[1m]');
  assert.equal(c.defaultEffort, 'high');
});

test('conflictPrompt is self-contained for a fresh session', () => {
  const { conflictPrompt } = require('../electron/prompt.cjs');
  const p = conflictPrompt({ key: 'NHQ-1', summary: 'Do things', mr: { ref: 'hq!1', iid: 1, source_branch: 'f', target_branch: 'dev' }, repo: { name: 'hq', worktree: 'D:/wt/hq' } });
  assert.match(p, /NHQ-1 — Do things/);
  assert.match(p, /D:\/wt\/hq/);
  assert.match(p, /git merge origin\/dev/);
});

test('conflict prompts: проверка по месту конфликта, без полной сборки и «чини до зелёного»', () => {
  const { conflictPrompt, reviewFixPrompt, CONFLICT_CHECK } = require('../electron/prompt.cjs');
  assert.match(CONFLICT_CHECK, /сабмодуле.*ничего не собирай/);
  assert.match(CONFLICT_CHECK, /только проект\(ы\) с этими файлами/);
  assert.match(CONFLICT_CHECK, /сборку проверит CI/);
  const p = conflictPrompt({ key: 'NHQ-1', mr: { ref: 'hq!1', source_branch: 'f', target_branch: 'dev' }, repo: { name: 'hq' } });
  assert.ok(p.includes(CONFLICT_CHECK));
  assert.doesNotMatch(p, /Чини, пока не станет зелёным/);
  const mr = { ref: 'hq!1', url: 'u', projectPath: 'hq/hq', iid: 1, source_branch: 'f', target_branch: 'hq' };
  const rf = reviewFixPrompt({ key: 'NHQ-1', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'hq' }, threads: [], conflict: true }] });
  assert.ok(rf.includes(CONFLICT_CHECK));
  assert.doesNotMatch(rf, /собери проект и прогони тесты; закоммить merge/);
  const plain = reviewFixPrompt({ key: 'NHQ-1', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'hq' }, threads: [] }] });
  assert.ok(!plain.includes(CONFLICT_CHECK));
});

test('myReview: approval kept by GitLab after new commits stays approved, with a note', () => {
  const L2 = require('../electron/logic.cjs');
  const resolved = [{ notes: [{ author: { username: 'anna' }, body: 'fix', resolvable: true, resolved: true, created_at: '2026-12-09T00:00:00Z' }] }];
  const r = L2.myReview({ discussions: resolved, me: 'anna', approvals: [{ username: 'anna', approvedAt: '2026-12-11T00:00:00Z' }], lastCommitAt: '2026-12-12T00:00:00Z' });
  assert.equal(r.state, 'approved');
  assert.equal(r.commitsAfterApproval, true);
  assert.equal(r.needsAction, false);
});

test('reviewFixPrompt: conflict first, then review threads', () => {
  const { reviewFixPrompt, threadsPrompt } = require('../electron/prompt.cjs');
  const mr = { ref: 'hq!1', url: 'u', projectPath: 'hq/hq', iid: 1, source_branch: 'f', target_branch: 'hq' };
  const p = reviewFixPrompt({ key: 'NHQ-1', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'hq' }, threads: [{ id: 'x', authorName: 'Ivan', body: 'fix it' }], conflict: true }] });
  assert.match(p, /сначала разреши конфликт/);
  assert.match(p, /git merge origin\/hq/);
  assert.ok(p.indexOf('git merge origin/hq') < p.indexOf('2. По каждому замечанию'));
  const plain = reviewFixPrompt({ key: 'NHQ-1', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'hq' }, threads: [{ id: 'x', authorName: 'Ivan', body: 'fix it' }] }] });
  assert.doesNotMatch(plain, /git merge origin/);
  assert.match(threadsPrompt({ key: 'NHQ-1', mr, repo: { name: 'hq' }, threads: [], host: 'h', me: 'anna', conflict: true }), /git merge origin\/hq/);
});

test('reviewFixPrompt: conflict in a submodule MR asks to move the parent pointer', () => {
  const { reviewFixPrompt } = require('../electron/prompt.cjs');
  const mr = { ref: 'fd.fiserv.client!36', url: 'u', projectPath: 'hq/clients/fd.fiserv.client', iid: 36, source_branch: 'NHQ-6770', target_branch: 'main' };
  const p = reviewFixPrompt({ key: 'NHQ-6770', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'fd.fiserv.client', submoduleOf: 'hq' }, threads: [], conflict: true }] });
  assert.match(p, /git merge origin\/main/);
  assert.match(p, /сабмодуль `hq`/);
});

test('reviewWorktreePath: папка из настроек, проект и номер MR в имени; пусто — как велит /mr-review', () => {
  assert.equal(L.reviewWorktreePath('D:\\wt\\review\\', { projectPath: 'hq/hq.tests', iid: 42 }), 'D:/wt/review/mr-review-hq_hq.tests-42');
  assert.equal(L.reviewWorktreePath('', { projectPath: 'hq/hq', iid: 1 }), '');
  assert.equal(L.reviewWorktreePath('  ', { projectPath: 'hq/hq', iid: 1 }), '');
  assert.equal(L.reviewWorktreePath('D:/wt', { projectPath: 'hq/hq' }), '');
});

test('reviewWorktreeSection: путь вместо .claude/worktrees; без папки — ничего', () => {
  assert.equal(P.reviewWorktreeSection(''), '');
  const t = P.reviewWorktreeSection('D:/wt/mr-review-hq_hq-7');
  assert.match(t, /git worktree add --detach D:\/wt\/mr-review-hq_hq-7 origin\/<source_branch>/);
  assert.match(t, /INSTEAD of `\.claude\/worktrees\/mr-review-<mrid>`/);
});

test('defaultWorktreesDir: диск D, если домашняя папка на C', () => {
  const { defaultWorktreesDir } = require('../electron/logic.cjs');
  assert.equal(defaultWorktreesDir({ home: 'C:\\Users\\Anna', hasD: true }), 'D:\\threadwork-worktrees');
  assert.equal(defaultWorktreesDir({ home: 'C:\\Users\\Anna', hasD: false }), 'C:\\Users\\Anna\\threadwork-worktrees');
  assert.equal(defaultWorktreesDir({ home: 'E:\\home', hasD: true }), 'E:\\home\\threadwork-worktrees');
  assert.equal(defaultWorktreesDir({ home: '/home/a', hasD: false }), '/home/a/threadwork-worktrees');
});

test('devWorktreePath: в папке задач или внутри клона', () => {
  assert.equal(L.devWorktreePath({ root: 'D:\\wt\\NHQ-1-hq', repoName: 'hq', repoPath: 'D:\\src\\SC', key: 'NHQ-1', line: 'hq' }), 'D:/wt/NHQ-1-hq/hq');
  assert.equal(L.devWorktreePath({ inClone: true, root: 'D:\\wt\\NHQ-1-hq', repoName: 'hq.tests', repoPath: 'D:\\src\\SC\\master\\hq.tests\\', key: 'NHQ-1', line: 'hq' }), 'D:/src/SC/master/hq.tests/.claude/worktrees/NHQ-1-hq');
});

test('промпты дают полный путь worktree, если он известен', () => {
  const issue = { key: 'NHQ-1', fields: { summary: 'Fix it' } };
  const t = P.taskPrompt({ issue, line: 'hq', repos: [{ name: 'hq', gitlab: 'hq/hq', branch: 'b', base: 'hq', worktree: 'D:\\src\\SC\\.claude\\worktrees\\NHQ-1-hq' }], dev: {} });
  assert.match(t, /`hq` — `D:\/src\/SC\/\.claude\/worktrees\/NHQ-1-hq`/);
  const th = P.threadsPrompt({ key: 'NHQ-1', mr: { ref: 'hq!1', source_branch: 'b' }, repo: { name: 'hq', worktree: 'D:/x/hq' }, threads: [] });
  assert.match(th, /worktree `D:\/x\/hq`/);
});

test('safeFileName: без путей, запрещённых символов и зарезервированных имён Windows', () => {
  assert.equal(L.safeFileName('C:\\Users\\x\\shot:1?.png'), 'shot_1_.png');
  assert.equal(L.safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(L.safeFileName('con.txt'), '_con.txt');
  assert.equal(L.safeFileName('  ...  ', 'file'), 'file');
  const long = L.safeFileName('a'.repeat(300) + '.log');
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('.log'));
});

test('withAttachments: пути файлов добавляются к сообщению, без файлов — текст как есть', () => {
  assert.equal(L.withAttachments('  привет ', []), 'привет');
  const m = L.withAttachments('Вот ошибка', ['C:\\a\\1-shot.png', 'C:\\a\\2-log.txt']);
  assert.ok(m.startsWith('Вот ошибка\n'));
  assert.ok(m.includes('- C:\\a\\1-shot.png') && m.includes('- C:\\a\\2-log.txt'));
  assert.ok(L.withAttachments('', ['x']).startsWith('Посмотри приложенные файлы.'));
});

test('поиск по задачам: несколько слов, MR, исполнитель, запуски', async () => {
  const S = await import('../src/search.mjs');
  const issue = { key: 'NHQ-6979', summary: 'TSYS Direct отчёт', status: 'Code Review', assignee: 'Anna P', mrs: [{ ref: 'core!578', title: 'NHQ-6979 TSYS', source_branch: 'nhq-6979-hq' }] };
  const t = S.issueSearchText(issue);
  assert.ok(S.matchesQuery(t, ''));
  assert.ok(S.matchesQuery(t, '6979'));
  assert.ok(S.matchesQuery(t, 'tsys  ОТЧЕТ'));
  assert.ok(S.matchesQuery(t, 'review anna'));
  assert.ok(S.matchesQuery(t, '!578'));
  assert.ok(!S.matchesQuery(t, 'tsys nhq-7000'));
  const run = { key: 'NHQ-7012', summary: 'Фильтр ISO', line: 'hq', repos: [{ name: 'netevia-core', branch: 'NHQ-7012-hq' }], lastText: 'Готово, тесты прошли' };
  const rt = S.runSearchText(run);
  assert.ok(S.matchesQuery(rt, 'core iso'));
  assert.ok(S.matchesQuery(rt, 'тесты'));
  assert.ok(!S.matchesQuery(rt, 'review'));
});

test('resolveWikiDir: своя папка с WIKI.md, автопоиск в папке с проектами, иначе пусто', () => {
  const have = (...paths) => (p) => paths.includes(p);
  assert.equal(L.resolveWikiDir({ configured: 'D:\\wiki\\', reposDir: 'D:\\src', exists: have('D:\\wiki\\WIKI.md') }), 'D:\\wiki');
  // указанная папка без WIKI.md — не подменяем автопоиском
  assert.equal(L.resolveWikiDir({ configured: 'D:\\wiki', reposDir: 'D:\\src', exists: have('D:\\src\\hq-llm-wiki\\WIKI.md') }), '');
  assert.equal(L.resolveWikiDir({ configured: '', reposDir: 'D:\\src', exists: have('D:\\src\\hq-llm-wiki\\WIKI.md') }), 'D:\\src\\hq-llm-wiki');
  assert.equal(L.resolveWikiDir({ configured: '', reposDir: 'D:\\src', exists: () => false }), '');
  assert.equal(L.resolveWikiDir({ configured: '  ', reposDir: '', exists: () => true }), '');
  assert.equal(L.resolveWikiDir({ configured: '/home/u/wiki/', reposDir: '', exists: have('/home/u/wiki/WIKI.md') }), '/home/u/wiki');
});

test('taskPrompt: секция вики — пути, свои файлы, пуш по настройке; без вики секции нет', () => {
  const issue = { key: 'NHQ-77', fields: { summary: 'S', issuetype: { name: 'Bug' } } };
  const repos = [{ name: 'hq', gitlab: 'hq/hq', branch: 'b', base: 'hq' }];
  const wiki = { dir: 'D:\\src\\hq-llm-wiki', email: 'dev@x.com', push: false };
  const t = P.taskPrompt({ issue, line: 'hq', repos, dev: {}, skill: 'SKILL', wiki });
  assert.match(t, /## Вики HQ/);
  assert.match(t, /D:\/src\/hq-llm-wiki\/\.agents/);
  assert.match(t, /wiki\/tasks\/task-nhq-77\.md/);
  assert.match(t, /tasks_dev@x\.com\.md/);
  assert.match(t, /Вики не пушь/);
  assert.match(t, /log_dev@x\.com\.md/, 'запись в личный лог (§8)');
  assert.match(t, /commit -m "NHQ-77 Wiki: /, 'коммит как принято в вики');
  assert.match(t, /grep -l "task-nhq-77" tasks_\*\.md/, 'проверка владельца (§13.2)');
  assert.match(t, /только главная сессия/);
  assert.ok(t.indexOf('## Вики HQ') < t.indexOf('SKILL'), 'секция вики — до текста skill');
  assert.match(P.taskPrompt({ issue, line: 'hq', repos, dev: {}, wiki: { ...wiki, push: true } }), /push origin main/);
  const ro = P.taskPrompt({ issue, line: 'hq', repos, dev: {}, wiki: { ...wiki, email: '' } });
  assert.match(ro, /только читай/);
  assert.doesNotMatch(ro, /След задачи/);
  assert.doesNotMatch(P.taskPrompt({ issue, line: 'hq', repos, dev: {} }), /Вики HQ/);
});

test('minutesUp: время к списанию округляется вверх до минуты', async () => {
  const { minutesUp } = await import('../src/timemath.mjs');
  assert.equal(minutesUp(0), 0);
  assert.equal(minutesUp(undefined), 0);
  assert.equal(minutesUp(1000), 1);
  assert.equal(minutesUp(60000), 1);
  assert.equal(minutesUp(60001), 2);
  assert.equal(minutesUp(14 * 60000 + 20000), 15);
});

test('estimateRoomMin: запас = оценка − списано − несписанное, без оценки и сверх неё — 0', async () => {
  const { estimateRoomMin, pendingByKey } = await import('../src/timemath.mjs');
  const h = 3600;
  assert.equal(estimateRoomMin({ est: 3 * h, spent: 2 * h }), 60);
  assert.equal(estimateRoomMin({ est: 3 * h, spent: 2 * h }, 45), 15);
  assert.equal(estimateRoomMin({ est: 3 * h, spent: 2 * h }, 60), 0);
  assert.equal(estimateRoomMin({ est: 3 * h, spent: 4 * h }), 0);
  assert.equal(estimateRoomMin({ est: 0, spent: 0 }), 0);
  assert.equal(estimateRoomMin(undefined), 0);
  assert.deepEqual(pendingByKey([{ key: 'NHQ-1', ms: 60001 }, { key: 'NHQ-1', ms: 60000 }, { key: 'NHQ-2', ms: 1000 }]), { 'NHQ-1': 3, 'NHQ-2': 1 });
});

test('planDayFill: добивка до нормы в пределах оценки, чужие и без оценки — мимо', async () => {
  const { planDayFill, overEstimateMin } = await import('../src/timemath.mjs');
  const h = 3600;
  const tasks = {
    'NHQ-1': { est: 10 * h, spent: 2 * h, mine: true },
    'NHQ-2': { est: 3 * h, spent: 2 * h, mine: true }, // запас 60 мин
    'NHQ-3': { est: 5 * h, spent: 0, mine: false },
    'NHQ-4': { est: 0, spent: h, mine: true },
  };
  // 8 ч: в Tempo 60 мин (NHQ-3 ревью), Claude 60 + 60 + 30 → не хватает 270
  const p = planDayFill({ normMin: 480, loggedMin: { 'NHQ-3': 60 }, rowsMin: { 'NHQ-1': 60, 'NHQ-2': 60, 'NHQ-4': 30 }, pendingMin: { 'NHQ-1': 60, 'NHQ-2': 30 }, tasks });
  assert.equal(p.need, 270);
  // NHQ-2: запас 60 - 30 несписанных = 30, упирается; остальное — NHQ-1
  assert.deepEqual(p.fill.map((f) => [f.key, f.minutes]), [['NHQ-1', 240], ['NHQ-2', 30]]);
  assert.equal(p.short, 0);
  assert.deepEqual(p.skipped.map((s) => s.reason).sort(), ['нет оценки', 'чужая']);
  // запаса не хватает: остаток виден, без служебной задачи не распределяется
  const q = planDayFill({ normMin: 480, rowsMin: { 'NHQ-2': 60 }, tasks });
  assert.deepEqual(q.fill.map((f) => [f.key, f.minutes]), [['NHQ-2', 60]]);
  assert.equal(q.short, 360);
  const r = planDayFill({ normMin: 480, rowsMin: { 'NHQ-2': 60 }, tasks, serviceKey: 'NHQ-9' });
  assert.deepEqual(r.fill.map((f) => [f.key, f.minutes, !!f.service]), [['NHQ-2', 60, false], ['NHQ-9', 360, true]]);
  assert.equal(r.short, 0);
  // перебор: ничего не добивается
  const o = planDayFill({ normMin: 480, loggedMin: { 'NHQ-1': 500 }, tasks });
  assert.equal(o.over, 20); assert.deepEqual(o.fill, []);
  // округление: сумма ровно до нормы
  const e = planDayFill({ normMin: 480, rowsMin: { 'NHQ-1': 1, 'NHQ-5': 1, 'NHQ-6': 1 }, tasks: { 'NHQ-1': tasks['NHQ-1'], 'NHQ-5': tasks['NHQ-1'], 'NHQ-6': tasks['NHQ-1'] } });
  assert.equal(e.fill.reduce((n, f) => n + f.minutes, 0), 477);
  // за оценкой с учётом несписанного
  assert.equal(overEstimateMin(tasks['NHQ-2'], 90), 30);
  assert.equal(overEstimateMin(tasks['NHQ-2'], 60), 0);
  assert.equal(overEstimateMin(tasks['NHQ-4'], 999), 0);
});

test('pushOrder: сабмодуль пушится раньше родителя, остальной порядок прежний', () => {
  const hq = { name: 'hq', gitlab: 'hq/hq' };
  const tests = { name: 'hq.tests', gitlab: 'hq/hq.tests' };
  const other = { name: 'core', gitlab: 'hq/core' };
  const gm = { hq: '[submodule "hq.tests"]\n\tpath = hq.tests\n\turl = ../hq.tests.git\n' };
  assert.deepEqual(L.pushOrder([hq, other, tests], gm).map((x) => x.name), ['hq.tests', 'hq', 'core']);
  assert.deepEqual(L.pushOrder([tests, hq], gm).map((x) => x.name), ['hq.tests', 'hq']);
  assert.deepEqual(L.pushOrder([hq, other], {}).map((x) => x.name), ['hq', 'core']);
  assert.deepEqual(L.pushOrder(undefined), []);
});

test('mergedMrFor: ветка после squash-merge не пушится заново, новые коммиты — пушатся', () => {
  const merged = [{ iid: 338, sha: 'aaa', web_url: 'u338', commits: ['aaa', 'bbb', 'ccc'] }];
  assert.equal(L.mergedMrFor('aaa', merged).iid, 338); // HEAD = последний коммит смерженного MR
  assert.equal(L.mergedMrFor('bbb\n', merged).iid, 338); // HEAD позади (старый worktree)
  assert.equal(L.mergedMrFor('ddd', merged), null); // после merge появились новые коммиты
  assert.equal(L.mergedMrFor('aaa', []), null);
  assert.equal(L.mergedMrFor('', merged), null);
  assert.equal(L.mergedMrFor('aaa', undefined), null);
});

test('freeTaskBranch: после merge — следующая ветка, открытый MR или ветка без MR — та же', async () => {
  const pick = (map) => L.freeTaskBranch('NHQ-1-hq', async (b) => map[b] || []);
  const merged = (iid, at) => ({ iid, state: 'merged', merged_at: at });
  assert.deepEqual(await pick({}), { branch: 'NHQ-1-hq', merged: null });
  assert.equal((await pick({ 'NHQ-1-hq': [{ state: 'closed' }] })).branch, 'NHQ-1-hq');
  assert.equal((await pick({ 'NHQ-1-hq': [merged(1, '2026-12-01T00:00:00Z'), { state: 'opened' }] })).branch, 'NHQ-1-hq');
  const one = await pick({ 'NHQ-1-hq': [merged(1, '2026-12-01T00:00:00Z'), merged(2, '2026-12-05T00:00:00Z')] });
  assert.equal(one.branch, 'NHQ-1-hq-2');
  assert.equal(one.merged.iid, 2, 'последний смерженный');
  assert.equal(one.merged.branch, 'NHQ-1-hq');
  const cont = await pick({ 'NHQ-1-hq': [merged(1)], 'NHQ-1-hq-2': [{ state: 'opened' }] });
  assert.equal(cont.branch, 'NHQ-1-hq-2');
  assert.equal(cont.merged.iid, 1, 'продолжение второго раунда — всё ещё переоткрытая задача');
  assert.equal((await pick({ 'NHQ-1-hq': [merged(1)], 'NHQ-1-hq-2': [merged(3)] })).branch, 'NHQ-1-hq-3');
  await assert.rejects(L.freeTaskBranch('b', async () => { throw new Error('GitLab'); }), /GitLab/);
});

test('переоткрытая задача: раздел в промптах разработки и плана, старый план — справка', () => {
  const issue = { key: 'NHQ-1', fields: { summary: 'S' } };
  const reopened = [{ name: 'hq', url: 'http://mr/810', mergedAt: '2026-12-16T15:00:33.454Z', oldBranch: 'NHQ-1-hq', branch: 'NHQ-1-hq-2', oldWorktree: 'C:\\wt\\hq', extra: ['abc123 fix'] }];
  const plan = { text: 'PLAN', source: 'jira', at: Date.parse('2026-12-01T00:00:00Z') };
  const t = P.taskPrompt({ issue, line: 'hq', repos: [], dev: {}, plan, reopened });
  assert.match(t, /## Задача переоткрыта/);
  assert.match(t, /http:\/\/mr\/810.*новая ветка `NHQ-1-hq-2`.*C:\/wt\/hq/);
  assert.match(t, /abc123 fix/);
  assert.match(t, /план прошлого раунда/);
  assert.match(t, /## План прошлого раунда[^]*PLAN/);
  assert.doesNotMatch(t, /## Утверждённый план/);
  assert.doesNotMatch(P.taskPrompt({ issue, line: 'hq', repos: [], dev: {}, reopened, plan: { ...plan, at: Date.parse('2026-12-28T00:00:00Z') } }), /план прошлого раунда/);
  assert.doesNotMatch(P.taskPrompt({ issue, line: 'hq', repos: [], dev: {}, reopened: [] }), /переоткрыта/);
  const p = P.planPrompt({ issue, reopened: [{ ...reopened[0], branch: undefined }] });
  assert.match(p, /## Задача переоткрыта/);
  assert.doesNotMatch(p, /Работай только в новой ветке/);
});

test('issueLines: все комментарии целиком, ни один не обрезан и не пропущен', () => {
  const comments = Array.from({ length: 12 }, (_, i) => ({ author: { displayName: `U${i}` }, created: '2026-12-25T22:59:01.000+0300', body: `<${i}>${'x'.repeat(20000)}</${i}>` }));
  const t = P.issueLines({ fields: { comment: { comments } } }).join('\n');
  for (const c of comments) assert.ok(t.includes(c.body));
  assert.match(t, /- U0 \(2026-12-25 22:59\): /);
});

test('reopenInfo: кто переоткрыл и комментарий тестировщика с причиной', () => {
  const tester = { displayName: 'Tester', accountId: 't' };
  const h = (created, author, to) => ({ created, author, items: [{ field: 'status', toString: to }] });
  const c = (created, author, body) => ({ created, author, body });
  const histories = [h('2026-12-01T10:00:00.000+0300', tester, 'Reopened'), h('2026-12-16T18:01:00.000+0300', { displayName: 'Dev', accountId: 'd' }, 'Ready for testing Stage'), h('2026-12-25T22:59:40.000+0300', tester, 'Reopened')];
  const iss = (...comments) => ({ fields: { comment: { comments } } });
  const long = 'причина ' + 'y'.repeat(9000);
  const r = L.reopenInfo(iss(
    c('2026-12-01T10:00:00.000+0300', tester, 'старая причина'),
    c('2026-12-25T22:59:00.000+0300', tester, long),
    c('2026-12-26T10:00:00.000+0300', { displayName: 'gitlab', accountId: 'g' }, 'commit'),
    c('2026-12-26T11:00:00.000+0300', { displayName: 'PM', accountId: 'p' }, 'срочно')), histories);
  assert.equal(r.by, 'Tester');
  assert.deepEqual(r.comments.map((x) => x.text), [long]);
  // причину написал другой человек — первый комментарий после перехода
  assert.equal(L.reopenInfo(iss(c('2026-12-24T10:00:00.000+0300', { displayName: 'A' }, 'до'), c('2026-12-26T10:00:00.000+0300', { displayName: 'B' }, 'после')), histories).comments[0].text, 'после');
  assert.equal(L.reopenInfo(iss(), histories.slice(1, 2)), null);
  assert.deepEqual(L.reopenInfo(iss(), [h('2026-12-25T22:59:40.000+0300', tester, 'Открыто повторно')]).comments, []);
  // в промпте — полностью; причина до последнего merge — уже закрыта
  const issue = { key: 'NHQ-1', fields: { summary: 'S' } };
  assert.ok(P.taskPrompt({ issue, line: 'hq', repos: [], dev: {}, reopen: r }).includes(long));
  assert.ok(P.planPrompt({ issue, reopen: r }).includes(long));
  assert.ok(!P.taskPrompt({ issue, line: 'hq', repos: [], dev: {}, reopen: r, reopened: [{ name: 'hq', url: 'u', oldBranch: 'b', mergedAt: '2026-12-27T00:00:00Z' }] }).includes(long));
});

test('suggestDevLine: план → линия последнего смерженного MR → текст задачи', () => {
  const issue = { fields: { summary: '', description: 'merge into dev' } };
  const lines = ['hq', 'dev'];
  const rounds = { hq: [{ ref: 'hq!810', mergedAt: '2026-12-16T15:00:00Z' }], dev: [{ ref: 'hq!700', mergedAt: '2026-11-01T00:00:00Z' }] };
  const s = L.suggestDevLine({ issue, lines, rounds });
  assert.equal(s.line, 'hq');
  assert.match(s.reason, /hq!810/);
  assert.equal(L.suggestDevLine({ issue, lines, rounds, plan: { line: 'dev', at: Date.parse('2026-12-28') } }).line, 'dev');
  assert.equal(L.suggestDevLine({ issue, lines, rounds, plan: { line: 'dev', at: Date.parse('2026-12-01') } }).line, 'hq', 'план до merge не считается');
  assert.equal(L.suggestDevLine({ issue, lines }).line, 'dev');
});

test('unread: новый ответ Claude после последнего открытия чата', async () => {
  const U = await import('../src/unread.mjs');
  const done = { id: 'A@hq', status: 'done', finishedAt: 2000 };
  assert.equal(U.isUnread(done, {}), true, 'никогда не открывали');
  assert.equal(U.isUnread(done, { 'A@hq': 1500 }), true, 'ответ пришёл после открытия');
  assert.equal(U.isUnread(done, { 'A@hq': 2500 }), false, 'открыли после ответа');
  assert.equal(U.isUnread({ ...done, status: 'running' }, {}), false, 'пока работает — не помечаем');
  assert.equal(U.isUnread({ id: 'B', status: 'idle' }, {}), false, 'ходов ещё не было');
  // первый запуск: всё уже законченное — прочитано, но не откатываем более позднюю отметку
  const seeded = U.seedSeen([done, { id: 'C', finishedAt: 100 }, { id: 'D' }], { C: 300 });
  assert.deepEqual(seeded, { 'A@hq': 2000, C: 300 });
  assert.equal(U.isUnread(done, seeded), false);
  assert.deepEqual(U.pruneSeen([done], { 'A@hq': 1, gone: 2 }), { 'A@hq': 1 });
});

test('extractTaskPlan: последний блок между маркерами', () => {
  assert.equal(L.extractTaskPlan('нет плана'), null);
  assert.equal(L.extractTaskPlan(''), null);
  assert.equal(L.extractTaskPlan(null), null);
  assert.equal(L.extractTaskPlan(`x\n${L.TASK_PLAN_START}\n# План\n- шаг\n${L.TASK_PLAN_END}\nQUESTION: ?`), '# План\n- шаг');
  const two = `${L.TASK_PLAN_START}\nстарый\n${L.TASK_PLAN_END}\n${L.TASK_PLAN_START}\nновый\n${L.TASK_PLAN_END}`;
  assert.equal(L.extractTaskPlan(two), 'новый');
  assert.equal(L.extractTaskPlan(`${L.TASK_PLAN_START}\nбез конца\n`), 'без конца');
  assert.equal(L.extractTaskPlan(`${L.TASK_PLAN_START}\n  \n${L.TASK_PLAN_END}`), null);
});

test('markdownToJiraWiki: разметка Jira', () => {
  const md = [
    '# Заголовок', '## Под', '**жирный** и *курсив* и `код {x}` [ссылка](https://a.b) ~~было~~',
    '- пункт', '  - вложенный', '- [ ] задача', '- [x] готово', '1. раз', '2. два',
    '| A | B |', '|---|---|', '| 1 | **2** |', '', '```sql', 'select *', '```', '> цитата', '---',
  ].join('\n');
  const w = L.markdownToJiraWiki(md).split('\n');
  assert.equal(w[0], 'h1. Заголовок');
  assert.equal(w[1], 'h2. Под');
  assert.equal(w[2], '*жирный* и _курсив_ и {{код \\{x\\}}} [ссылка|https://a.b] -было-');
  assert.deepEqual(w.slice(3, 9), ['* пункт', '** вложенный', '* ☐ задача', '* ☑ готово', '# раз', '# два']);
  assert.ok(w.includes('||A||B||'));
  assert.ok(w.includes('| 1 | *2* |'));
  assert.ok(!w.some((l) => /^\|-/.test(l)), 'строка-разделитель таблицы убрана');
  const code = w.indexOf('{code:sql}');
  assert.ok(code > 0);
  assert.equal(w[code + 1], 'select *', 'внутри кода разметку не трогаем');
  assert.equal(w[code + 2], '{code}');
  assert.ok(w.includes('bq. цитата'));
  assert.ok(w.includes('----'));
});

test('planPrompt: только чтение, маркеры, вопросы', () => {
  const issue = { key: 'NHQ-5380', fields: { summary: 'Описать процесс', description: 'Без кода', status: { name: 'Открыть' } } };
  const p = P.planPrompt({ issue, repos: [{ name: 'hq', path: 'D:\\src\\hq' }], wiki: { dir: 'D:\\wiki' }, extra: 'Пиши кратко' });
  assert.match(p, /NHQ-5380/);
  assert.match(p, /=== PLAN ===[\s\S]*=== END PLAN ===/);
  assert.match(p, /QUESTION: /);
  assert.match(p, /только чтение/i);
  assert.ok(p.includes('D:/src/hq'));
  assert.ok(p.includes('D:/wiki/index.md'));
  assert.match(p, /Пиши кратко/);
  assert.match(p, /ThreadWork/);
  assert.match(p, /## Summary/);
  assert.match(p, /на английском/);
  assert.match(p, /по-русски/);
  assert.match(P.planPrompt({ issue }), /клона репозитория нет/i);
});

test('taskPrompt включает данные задачи через issueLines', () => {
  const issue = { key: 'NHQ-2', fields: { summary: 's', description: 'описание задачи', status: { name: 'Открыть' }, labels: ['l1'] } };
  const lines = P.issueLines(issue).join('\n');
  assert.match(lines, /описание задачи/);
  assert.ok(P.taskPrompt({ issue, line: 'hq', repos: [], dev: {} }).includes(lines));
});

test('chattime: время сообщений, длительность блоков и этапов', async () => {
  const C = await import('../src/chattime.mjs');
  const now = new Date(2026, 11, 16, 18, 0).getTime();
  assert.equal(C.clock(new Date(2026, 11, 16, 9, 5).getTime(), now), '09:05');
  assert.equal(C.clock(new Date(2026, 11, 15, 23, 59).getTime(), now), '15 дек 23:59');
  assert.equal(C.clock(new Date(2025, 0, 2, 7, 0).getTime(), now), '2 янв 2025 07:00');
  assert.equal(C.clock(null, now), '');
  assert.equal(C.durText(12400), '12 с');
  assert.equal(C.durText(185000), '3 мин 05 с');
  assert.equal(C.durText(67 * 60000), '1 ч 07 мин');
  assert.equal(C.durText(51 * 3600000), '2 дн 3 ч');
  assert.equal(C.stopwatch(42000), '0:42');
  assert.equal(C.stopwatch(3725000), '1:02:05');
  const s = 1000;
  const T = now;
  const chat = [
    { type: 'user', t: T },
    { type: 'act', items: [{ t: T + 5 * s }, { t: T + 20 * s }] },
    { type: 'claude', t: T + 30 * s },
    { type: 'act', items: [{ t: T + 40 * s }] },
    { type: 'claude', t: T + 60 * s, tEnd: T + 61 * s },
    { type: 'user', t: T + 361 * s },
    { type: 'act', items: [{ t: T + 370 * s }, { t: T + 400 * s }] },
  ];
  const { chat: out, turnStart } = C.timeChat(chat);
  assert.equal(out[1].ms, 20 * s, 'блок действий — от моего сообщения до последнего действия');
  assert.equal(out[3].ms, 10 * s, 'следующий блок — от ответа Claude');
  assert.equal(out[2].turnMs, undefined, 'промежуточный ответ не подписан');
  assert.equal(out[4].turnMs, 61 * s, 'этап — до итога хода');
  assert.equal(out[5].waitMs, 300 * s, 'мой ответ — через 5 минут после конца хода');
  assert.equal(out[6].turnMs, 39 * s, 'ход без ответа текстом подписан у блока действий');
  assert.equal(turnStart, T + 361 * s);
  const open = C.timeChat(chat, { open: true }).chat;
  assert.equal(open[6].turnMs, undefined, 'идущий ход не подписан — для него живой счётчик');
  assert.equal(open[4].turnMs, 61 * s);
  // запуск без моего сообщения: этап считается с первой записи
  assert.equal(C.timeChat([{ type: 'act', items: [{ t: T + 10 * s }] }, { type: 'claude', t: T + 70 * s }]).chat[1].turnMs, 60 * s);
  assert.equal(chat[1].ms, undefined, 'исходные сообщения не меняются');
});

test('findJiraPlan: последний комментарий с подписью ThreadWork, без подписи', () => {
  const sig = L.TASK_PLAN_SIGNATURE;
  const comments = [
    { id: '1', created: '2026-12-10T10:00:00.000+0200', body: `h2. Summary\nold\n\n----\n${sig}` },
    { id: '2', created: '2026-12-12T10:00:00.000+0200', body: 'обычный комментарий' },
    { id: '3', created: '2026-12-11T10:00:00.000+0200', body: `h2. Summary\nnew\n\n----\n${sig}` },
  ];
  const p = L.findJiraPlan(comments);
  assert.equal(p.id, '3');
  assert.equal(p.text, 'h2. Summary\nnew');
  assert.equal(L.findJiraPlan([{ body: 'нет плана' }]), null);
  assert.equal(L.findJiraPlan([]), null);
});

test('pickTaskPlan: сессия, Jira, запреты', () => {
  const jira = { text: 'jira plan', at: 1000 };
  const run = (planAsk, extra = {}) => ({ status: 'done', planAsk, ...extra });
  assert.deepEqual(L.pickTaskPlan(null, null), { ok: false, reason: 'none' });
  assert.equal(L.pickTaskPlan(null, jira).source, 'jira');
  assert.equal(L.pickTaskPlan(run({ text: 'local', state: 'ask', at: 2000 }), jira).source, 'session');
  assert.equal(L.pickTaskPlan(run({ text: 'local', state: 'declined', at: 500 }), jira).source, 'jira', 'в Jira свежее');
  assert.equal(L.pickTaskPlan(run({ text: 'local', state: 'published', at: 500, publishedAt: 1500 }), jira).source, 'session');
  assert.equal(L.pickTaskPlan(run(null), jira).source, 'jira', 'сессия без плана — берём из Jira');
  assert.equal(L.pickTaskPlan(run({ text: 'x', state: 'draft' }), jira).reason, 'questions');
  assert.equal(L.pickTaskPlan(run(null, { needsAnswer: true }), jira).reason, 'questions');
  assert.equal(L.pickTaskPlan({ status: 'running' }, jira).reason, 'busy');
});

test('taskPrompt: утверждённый план заменяет разведку и план skill', () => {
  const issue = { key: 'NHQ-1', fields: { summary: 'S' } };
  const t = P.taskPrompt({ issue, line: 'hq', repos: [], dev: {}, skill: '# skill', plan: { text: '## Phases\n1. do it', source: 'jira' } });
  assert.match(t, /## Утверждённый план задачи/);
  assert.match(t, /опубликован комментарием в Jira/);
  assert.match(t, /## Phases\n1\. do it/);
  assert.ok(t.indexOf('Утверждённый план') < t.indexOf('# skill'));
  assert.doesNotMatch(P.taskPrompt({ issue, line: 'hq', repos: [], dev: {}, skill: '' }), /Утверждённый план/);
});

test('devBusy: занятый чат задачи блокирует новый запуск, план и ревью коллег — нет', () => {
  assert.equal(L.devBusy([]), null);
  assert.equal(L.devBusy([{ line: 'plan', status: 'running' }, { line: 'review', status: 'queued' }]), null);
  assert.equal(L.devBusy([{ id: 'K', line: 'hq', kind: 'plan', status: 'running' }]), null, 'план проверяет pickTaskPlan');
  assert.equal(L.devBusy([{ line: 'hq', status: 'done' }, { line: 'dev', status: 'failed' }]), null);
  assert.match(L.devBusy([{ line: 'hq', status: 'running' }]), /уже работает по задаче \(hq\)/);
  assert.match(L.devBusy([{ line: 'dev', kind: 'task', status: 'queued' }]), /\(dev\)/);
  assert.match(L.devBusy([{ line: 'hq', kind: 'review', self: true, status: 'running' }]), /саморевью/);
  assert.match(L.devBusy([{ line: 'hq', status: 'idle', needsAnswer: true }]), /ждёт ответа/);
});

test('pickTaskPlan: чат задачи занят не планом — план берётся', () => {
  const jira = { text: 'jira plan', at: 1000 };
  assert.equal(L.pickTaskPlan({ kind: 'task', status: 'running', planAsk: { text: 'p', state: 'published', at: 2000 } }, jira).source, 'session');
  assert.equal(L.pickTaskPlan({ kind: 'review', status: 'idle', needsAnswer: true }, jira).source, 'jira');
  assert.equal(L.pickTaskPlan({ kind: 'plan', status: 'queued' }, jira).reason, 'busy');
});

test('mergeTaskRuns: запуски задачи сводятся в один чат, ревью коллег остаются', () => {
  const log = (t, text) => [{ t, kind: 'text', text }];
  const runs = [
    { id: 'NHQ-1@plan', key: 'NHQ-1', line: 'plan', dir: 'W/NHQ-1-plan', cwd: 'W/NHQ-1-plan', sessionId: 'sp', createdAt: 1, updatedAt: 5, status: 'done', kind: 'plan', log: log(1, 'plan'), costUsd: 1, agentMs: 10,
      planAsk: { text: 'P', state: 'published', at: 4 }, planRepos: [{ name: 'hq', path: 'W/NHQ-1-plan/hq' }], planLine: 'hq' },
    { id: 'NHQ-1@hq', key: 'NHQ-1', line: 'hq', dir: 'W/NHQ-1-hq', cwd: 'W/NHQ-1-hq', sessionId: 'sd', createdAt: 6, updatedAt: 20, status: 'done', kind: 'task', summary: 'Task', log: log(6, 'dev'), costUsd: 2, agentMs: 20,
      repos: [{ name: 'hq', worktree: 'W/NHQ-1-hq/hq', branch: 'NHQ-1-hq' }], mrLinks: [{ ref: 'hq!1', url: 'u1' }] },
    { id: 'review:NHQ-1', key: 'NHQ-1', line: 'review', self: true, sessionId: 'sr', cwd: 'C/hq', createdAt: 21, updatedAt: 30, status: 'done', kind: 'review', log: log(21, 'review'), costUsd: 4, effort: 'high',
      reviewResults: [{ ref: 'hq!1' }], chatRef: 'hq!1', mrLinks: [{ ref: 'hq!1', url: 'u1' }] },
    { id: 'review:NHQ-2', key: 'NHQ-2', line: 'review', self: false, sessionId: 'x', log: [], createdAt: 1 },
    { id: 'NHQ-3@dev', key: 'NHQ-3', line: 'dev', dir: 'W/NHQ-3-dev', sessionId: 's3', log: log(1, 'only'), repos: [], createdAt: 1, updatedAt: 2 },
  ];
  const out = L.mergeTaskRuns(runs, 100);
  assert.deepEqual(out.map((r) => r.id).sort(), ['NHQ-1', 'NHQ-3', 'review:NHQ-2']);
  const m = out.find((r) => r.id === 'NHQ-1');
  assert.equal(m.sessionId, 'sd', 'продолжается сессия разработки, не саморевью и не плана');
  assert.equal(m.cwd, 'W/NHQ-1-hq');
  assert.equal(m.line, 'hq');
  assert.deepEqual(m.lines, ['hq']);
  assert.equal(m.task, true);
  assert.equal(m.summary, 'Task');
  assert.equal(m.costUsd, 7);
  assert.equal(m.agentMs, 30);
  assert.equal(m.planAsk.state, 'published');
  assert.equal(m.planLine, 'hq');
  assert.deepEqual(m.reviewResults, [{ ref: 'hq!1' }]);
  assert.equal(m.reviewEffort, 'high');
  assert.equal(m.chatRef, undefined);
  assert.deepEqual(m.repos, [{ name: 'hq', worktree: 'W/NHQ-1-hq/hq', branch: 'NHQ-1-hq', line: 'hq' }]);
  assert.equal(m.mrLinks.length, 1);
  assert.deepEqual(m.formerIds.sort(), ['NHQ-1@hq', 'NHQ-1@plan', 'review:NHQ-1']);
  assert.deepEqual(m.formerDirs.sort(), ['W/NHQ-1-hq', 'W/NHQ-1-plan']);
  const texts = m.log.map((e) => e.text);
  assert.ok(texts.indexOf('plan') < texts.indexOf('dev') && texts.indexOf('dev') < texts.indexOf('review'));
  assert.ok(texts.some((t) => /раньше отдельный чат: план/.test(t)));
  assert.match(texts[texts.length - 1], /сведены в один.*разработка \(hq\)/);
  assert.equal(m.createdAt, 1);
  assert.equal(m.updatedAt, 30);
  const one = out.find((r) => r.id === 'NHQ-3');
  assert.equal(one.sessionId, 's3');
  assert.equal(one.dir, 'W/NHQ-3-dev');
  // повторный запуск миграции ничего не меняет
  const again = L.mergeTaskRuns(out, 100);
  assert.strictEqual(again.find((r) => r.id === 'NHQ-1'), m);
  // только план и саморевью: сессия плана, сессия ревью не продолжается
  const pr = L.mergeTaskRuns([runs[0], { ...runs[2], updatedAt: 50 }], 100)[0];
  assert.equal(pr.sessionId, 'sp');
  assert.equal(pr.line, null);
  // только саморевью: сессии нет (она в клоне)
  const r = L.mergeTaskRuns([runs[2]], 100)[0];
  assert.equal(r.sessionId, null);
  assert.equal(r.cwd, null);
  assert.equal(r.status, 'done');
  // предел лога
  assert.equal(L.mergeTaskRuns(runs.slice(0, 3), 3)[0].log.length, 3);
});

test('permissionArgs: пусто — режим как в Claude Code, иначе --permission-mode', () => {
  assert.deepEqual(L.permissionArgs(''), []);
  assert.deepEqual(L.permissionArgs(undefined), []);
  assert.deepEqual(L.permissionArgs('acceptEdits; rm -rf'), []);
  assert.deepEqual(L.permissionArgs('auto'), ['--permission-mode', 'auto']);
  assert.deepEqual(L.permissionArgs('bypassPermissions'), ['--permission-mode', 'bypassPermissions']);
});

test('splitQueueResults: ошибка по одной задаче не ломает очередь', () => {
  const queue = [{ key: 'NHQ-1' }, { key: 'NHQ-2' }, { key: 'NHQ-3' }];
  const ok = { key: 'NHQ-1', mrs: [] };
  const r = L.splitQueueResults(queue, [ok, { error: 'GitLab 502' }, null]);
  assert.deepEqual(r.items, [ok]);
  assert.deepEqual(r.failed, [{ key: 'NHQ-2', error: 'GitLab 502' }]);
});

test('createKeyCache: повтор из кэша, пустое живёт меньше, при отказе GitLab — старый ответ', async () => {
  let t = 0; const calls = []; let fail = false;
  const get = L.createKeyCache(async (k) => { calls.push(k); if (fail) throw new Error('too many'); return k === 'E' ? [] : [{ id: k }]; },
    { fullMs: 100, emptyMs: 10, now: () => t });
  assert.deepEqual(await get('A'), [{ id: 'A' }]);
  await get('A'); await get('E');
  assert.deepEqual(calls, ['A', 'E']);
  t = 20; await get('A'); await get('E');
  assert.deepEqual(calls, ['A', 'E', 'E']);
  t = 200; fail = true;
  assert.deepEqual(await get('A'), [{ id: 'A' }]);
  await assert.rejects(get('B'), /too many/);
});

test('createKeyCache: после отказа GitLab по частоте поиск на паузе', async () => {
  let t = 0; const calls = []; let limited = true;
  const get = L.createKeyCache(async (k) => { calls.push(k); if (limited) throw new Error('glab: This endpoint has been requested too many times. Try again later.'); return [{ id: k }]; },
    { blockMs: 100, now: () => t });
  await assert.rejects(get('A'), /too many/);
  await assert.rejects(get('B'), /too many/); // B не запрашивался — пауза
  assert.deepEqual(calls, ['A']);
  t = 150; limited = false;
  assert.deepEqual(await get('B'), [{ id: 'B' }]);
  assert.ok(L.isRateLimit('GitLab ограничил частоту запросов — повторю через пару минут'));
  assert.ok(!L.isRateLimit('glab: 404 Not Found'));
});

test('isAuthError: истёкший или отсутствующий вход Claude Code, а не любая ошибка', () => {
  assert.ok(L.isAuthError('Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.'));
  assert.ok(L.isAuthError('Invalid API key · Please run /login'));
  assert.ok(L.isAuthError('Not logged in'));
  assert.ok(!L.isAuthError('API Error: 400 model does not support this'));
  assert.ok(!L.isAuthError('тест вернул 4010 записей'));
  assert.ok(!L.isAuthError(''));
});

test('buildTimesheet: задачи × дни, норма по графику, недобор только по прошедшим дням', () => {
  const dates = L.datesBetween('2026-12-14', '2026-12-20');
  assert.equal(dates.length, 7);
  const schedule = dates.map((date, i) => ({ date, requiredSeconds: i < 5 ? 28800 : 0, type: i < 5 ? 'WORKING_DAY' : 'NON_WORKING_DAY' }));
  const claudeAttr = { key: '_Kind_', values: { development: 'ClaudeDev' } };
  const worklogs = [
    { issue: { id: 1 }, startDate: '2026-12-14', timeSpentSeconds: 4 * 3600, description: 'утро' },
    { issue: { id: 1 }, startDate: '2026-12-14', timeSpentSeconds: 4 * 3600, attributes: { values: [{ key: '_Kind_', value: 'ClaudeDev' }] } },
    { issue: { id: 2 }, startDate: '2026-12-15', timeSpentSeconds: 5 * 3600 },
    { issue: { id: 3 }, startDate: '2026-12-16', timeSpentSeconds: 9 * 3600 },
    { issue: { id: 2 }, startDate: '2026-12-01', timeSpentSeconds: 3600 }, // вне периода
  ];
  const issues = { 1: { key: 'NHQ-1', summary: 'Первая' }, 2: { key: 'NHQ-2', summary: '' } };
  const s = L.buildTimesheet({ dates, schedule, worklogs, issues, claudeAttr, today: '2026-12-17' });
  assert.deepEqual(s.rows.map((r) => [r.key, r.totalMin]), [['#3', 540], ['NHQ-1', 480], ['NHQ-2', 300]]);
  const r1 = s.rows.find((r) => r.key === 'NHQ-1');
  assert.equal(r1.cells['2026-12-14'], 480);
  assert.equal(r1.claudeMin, 240);
  assert.deepEqual(r1.notes['2026-12-14'], ['утро']);
  const d = Object.fromEntries(s.days.map((x) => [x.date, x]));
  // карточки дня для вида «Список»: каждая запись отдельно, с пометкой Claude
  assert.deepEqual(d['2026-12-14'].entries.map((e) => [e.key, e.summary, e.note, e.min, e.claude]),
    [['NHQ-1', 'Первая', 'утро', 240, false], ['NHQ-1', 'Первая', '', 240, true]]);
  assert.deepEqual(d['2026-12-19'].entries, []);
  assert.equal(d['2026-12-14'].missingMin, 0);
  assert.equal(d['2026-12-15'].missingMin, 180);
  assert.equal(d['2026-12-16'].overMin, 60);
  assert.equal(d['2026-12-17'].missingMin, 480); // сегодня — тоже недобор
  assert.equal(d['2026-12-18'].missingMin, 0); // будущее — не считаем
  assert.equal(d['2026-12-18'].past, false);
  assert.equal(d['2026-12-19'].normMin, 0);
  assert.deepEqual(s.totals, { loggedMin: 1320, normMin: 2400, normToDateMin: 1920, missingMin: 660, overMin: 60, missingDays: 2 });
});

test('buildTimesheet: без графика Tempo норма из настроек только в будни', () => {
  const s = L.buildTimesheet({ dates: L.datesBetween('2026-12-18', '2026-12-21'), schedule: null, fallbackSec: 7 * 3600, today: '2026-12-31' });
  assert.deepEqual(s.days.map((d) => d.normMin), [420, 0, 0, 420]);
  assert.equal(s.totals.missingMin, 840);
});

test('periodRange/shiftPeriod/fmtHM: неделя с понедельника, месяц, переход через год', async () => {
  const { periodRange, shiftPeriod, fmtHM } = await import('../src/timemath.mjs');
  assert.deepEqual(periodRange('week', '2026-12-18'), { from: '2026-12-14', to: '2026-12-20' });
  assert.deepEqual(periodRange('week', '2026-12-20'), { from: '2026-12-14', to: '2026-12-20' });
  assert.deepEqual(periodRange('week', '2026-12-31'), { from: '2026-12-28', to: '2027-01-03' });
  assert.deepEqual(periodRange('month', '2027-02-10'), { from: '2027-02-01', to: '2027-02-28' });
  assert.equal(shiftPeriod('week', '2026-12-18', 1), '2026-12-25');
  assert.equal(shiftPeriod('month', '2026-12-31', 1), '2027-01-01');
  assert.equal(shiftPeriod('month', '2027-01-15', -1), '2026-12-01');
  assert.deepEqual([fmtHM(45), fmtHM(420), fmtHM(440)], ['45м', '7ч', '7ч 20м']);
});

test('разрешения агента: правило «до конца запуска», ответ Claude, конфиг MCP', () => {
  assert.equal(L.commandHead('bash C:/Users/O/.claude/skills/send-to-review/scripts/send.sh NHQ-1'), 'bash');
  assert.equal(L.commandHead('"C:/Program Files/Git/bin/bash.exe" x.sh'), 'bash');
  assert.equal(L.commandHead('  git push origin x'), 'git');
  const rule = L.permissionRule('Bash', { command: 'bash a.sh' });
  assert.deepEqual(rule, { tool: 'Bash', head: 'bash', label: 'Bash(bash:*)' });
  assert.equal(L.permissionAllowed([rule], 'Bash', { command: 'bash other.sh' }), true);
  assert.equal(L.permissionAllowed([rule], 'Bash', { command: 'rm -rf x' }), false);
  assert.equal(L.permissionAllowed([rule], 'Write', { file_path: 'a' }), false);
  assert.equal(L.commandHead('$d = glab api "projects/x" | ConvertFrom-Json'), 'glab');
  assert.equal(L.commandHead('& "C:/Program Files/Git/cmd/git.exe" log'), 'git');
  const ps = L.permissionRule('PowerShell', { command: '$d = glab api "x" | ConvertFrom-Json; foreach ($t in $d) {}' });
  assert.deepEqual(ps, { tool: 'PowerShell', head: 'glab', label: 'PowerShell(glab *)' });
  assert.equal(L.permissionAllowed([ps], 'PowerShell', { command: 'glab mr list' }), true);
  assert.equal(L.permissionAllowed([ps], 'PowerShell', { command: 'Remove-Item x' }), false);
  assert.equal(L.permissionAllowed([ps], 'Bash', { command: 'glab mr list' }), false);
  const saved = L.rulesFromAllow(['PowerShell(glab *)', 'Bash(git:*)', 'Read', 'Bash(npm run test:*)', 'Bash(rm -rf *)', 'Bash(git * --force)']);
  assert.deepEqual(saved.map((x) => x.label), ['PowerShell(glab *)', 'Bash(git:*)', 'Read', 'Bash(npm run test:*)', 'Bash(rm -rf *)']); // шаблоны со * внутри оставляем Claude Code
  assert.equal(L.permissionAllowed(saved, 'PowerShell', { command: '$d = glab api "x" | ConvertFrom-Json' }), true);
  assert.equal(L.permissionAllowed(saved, 'PowerShell', { command: 'git push' }), false);
  // варианты правила, проверка, ответ модели
  const glab = '$d = glab api "projects/hq%2Fhq/merge_requests/1006/discussions" | ConvertFrom-Json; foreach ($t in $d) {}';
  assert.deepEqual(L.ruleVariants('PowerShell', { command: glab }), ['PowerShell(glab api *)', 'PowerShell(glab *)']);
  assert.deepEqual(L.ruleVariants('Bash', { command: 'bash C:/x/send.sh NHQ-1' }), ['Bash(bash C:/x/send.sh:*)', 'Bash(bash:*)']);
  assert.deepEqual(L.ruleVariants('Bash', { command: 'bash -c "rm x"' }), ['Bash(bash:*)']);
  assert.equal(L.permissionAllowed(L.rulesFromAllow(['Bash(bash C:/x/send.sh:*)']), 'Bash', { command: 'bash C:/x/send.sh NHQ-2' }), true);
  assert.equal(L.permissionAllowed(L.rulesFromAllow(['Bash(bash C:/x/send.sh:*)']), 'Bash', { command: 'bash C:/x/other.sh' }), false);
  assert.deepEqual(L.ruleVariants('Bash', { command: 'git push origin x' }), ['Bash(git push:*)', 'Bash(git:*)']);
  assert.deepEqual(L.ruleVariants('mcp__a__b', {}), ['mcp__a__b']);
  assert.equal(L.validRule('PowerShell(glab api *)', 'PowerShell'), true);
  assert.equal(L.validRule('PowerShell', 'PowerShell'), true);
  assert.equal(L.validRule('Bash(glab api *)', 'PowerShell'), false); // другой инструмент
  assert.equal(L.validRule('PowerShell(a)\n"x"', 'PowerShell'), false);
  assert.equal(L.validRule('PowerShell((x))', 'PowerShell'), false);
  assert.equal(L.ruleFromAi('Думаю так.\nRULE: `PowerShell(glab api *)`', 'PowerShell'), 'PowerShell(glab api *)');
  assert.equal(L.ruleFromAi('RULE: PowerShell', 'PowerShell'), null); // весь PowerShell от модели не берём
  assert.equal(L.ruleFromAi('RULE: Bash(rm:*)', 'PowerShell'), null);
  assert.equal(L.ruleFromAi('нет правила', 'PowerShell'), null);
  const api = L.rulesFromAllow(['PowerShell(glab api *)']);
  assert.equal(L.permissionAllowed(api, 'PowerShell', { command: glab }), true);
  assert.equal(L.permissionAllowed(api, 'PowerShell', { command: 'glab mr merge 5' }), false);
  assert.equal(L.permissionAllowed(api, 'PowerShell', { command: 'glab apix' }), false);
  const P2 = require('../electron/prompt.cjs').permRulePrompt({ toolName: 'PowerShell', command: glab, variants: ['PowerShell(glab *)'] });
  assert.match(P2, /RULE: <правило>/);
  assert.match(P2, /<command>\n\$d = glab api/);
  const w = L.permissionRule('mcp__srv__send', { a: 1 });
  assert.equal(w.label, 'mcp__srv__send');
  assert.equal(L.permissionAllowed([w], 'mcp__srv__send', { a: 2 }), true);
  assert.equal(L.permissionAllowed(undefined, 'Bash', { command: 'ls' }), false);

  assert.deepEqual(L.permissionReply('allow', { command: 'ls' }), { behavior: 'allow', updatedInput: { command: 'ls' } });
  assert.deepEqual(L.permissionReply('always', null), { behavior: 'allow', updatedInput: {} });
  assert.equal(L.permissionReply('forever', { a: 1 }).behavior, 'allow');
  const st = { model: 'opus', permissions: { allow: ['Read'], deny: ['X'] } };
  assert.deepEqual(L.withAllowRule(st, 'Bash(git:*)'), { model: 'opus', permissions: { allow: ['Read', 'Bash(git:*)'], deny: ['X'] } });
  assert.deepEqual(st.permissions.allow, ['Read']); // исходник не меняется
  assert.equal(L.withAllowRule(st, 'Read'), null); // уже есть — не писать
  assert.deepEqual(L.withAllowRule({}, 'PowerShell'), { permissions: { allow: ['PowerShell'] } });
  assert.equal(L.permissionReply('deny', {}).behavior, 'deny');
  assert.match(L.permissionReply('deny', {}, 'не сейчас').message, /не сейчас/);

  const d = L.describePermission('Bash', { command: 'bash x.sh', description: 'Send to review' });
  assert.equal(d.title, 'Команда');
  assert.equal(d.detail, 'bash x.sh');
  assert.equal(d.description, 'Send to review');
  assert.equal(L.describePermission('Write', { file_path: 'C:/a.txt', content: 'x' }).detail, 'C:/a.txt');

  const cfg = L.permissionMcpConfig({ execPath: 'C:/TW/ThreadWork.exe', script: 'C:/TW/permmcp.cjs', url: 'http://127.0.0.1:1/ask', token: 't', runId: 'NHQ-1@hq' });
  const srv = cfg.mcpServers.threadwork;
  assert.equal(srv.command, 'C:/TW/ThreadWork.exe');
  assert.equal(srv.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(srv.env.TW_RUN_ID, 'NHQ-1@hq');
  assert.equal(L.PERM_TOOL_FULL, 'mcp__threadwork__approve');
});

test('MCP-сервер разрешений: initialize, tools/list и вызов через брокер', async () => {
  const { spawn } = require('child_process');
  const path = require('path');
  const { startBroker } = require('../electron/permbroker.cjs');
  const seen = [];
  const b = await startBroker(async (ask) => { seen.push(ask); return L.permissionReply(ask.input.command === 'ok' ? 'allow' : 'deny', ask.input, 'нет'); });
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'electron', 'permmcp.cjs')], { env: { ...process.env, TW_PERM_URL: b.url, TW_PERM_TOKEN: b.token, TW_RUN_ID: 'R1', TW_TAG: 'T' } });
  const replies = new Map();
  let buf = '';
  child.stdout.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); replies.get(m.id)?.(m); } });
  const rpc = (id, method, params) => new Promise((res) => { replies.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await rpc(2, 'tools/list', {});
    assert.equal(list.result.tools[0].name, 'approve');
    const yes = await rpc(3, 'tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'ok' }, tool_use_id: 'u1' } });
    assert.deepEqual(JSON.parse(yes.result.content[0].text), { behavior: 'allow', updatedInput: { command: 'ok' } });
    const no = await rpc(4, 'tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'rm' } } });
    assert.equal(JSON.parse(no.result.content[0].text).behavior, 'deny');
    assert.deepEqual(seen[0], { runId: 'R1', tag: 'T', toolName: 'Bash', input: { command: 'ok' }, toolUseId: 'u1' });
    // чужой токен — отказ
    const r = await fetch(b.url, { method: 'POST', headers: { authorization: 'Bearer bad' }, body: '{}' });
    assert.equal(r.status, 403);
  } finally {
    child.kill();
    b.server.close();
  }
});

test('pickRun: «Разработка» без перехода открывает мой чат, где Claude работает', async () => {
  const P = await import('../src/devpick.mjs');
  const others = { id: 'R@review', line: 'review', status: 'running' };
  const selfReview = { id: 'S@review', line: 'review', self: true, status: 'done' };
  const doneMine = { id: 'A@hq', line: 'hq', status: 'done' };
  const asks = { id: 'B@hq', line: 'hq', status: 'done', needsAnswer: true };
  const busy = { id: 'C@dev', line: 'dev', status: 'running' };
  assert.equal(P.isOthers(others), true);
  assert.equal(P.isOthers(selfReview), false, 'саморевью — моё');
  assert.equal(P.pickRun([others, doneMine, asks, busy], 'mine').id, 'C@dev', 'сначала мой работающий, чужое ревью не берём');
  assert.equal(P.pickRun([others, doneMine, asks], 'mine').id, 'B@hq', 'потом тот, что ждёт меня');
  assert.equal(P.pickRun([others, doneMine, selfReview], 'mine').id, 'A@hq', 'иначе самый свежий мой');
  assert.equal(P.pickRun([others, doneMine], 'others').id, 'R@review');
  assert.equal(P.pickRun([others], 'mine'), null, 'моих нет');
  assert.equal(P.waitsForMe({ planAsk: { state: 'ask' } }), true);
  assert.equal(P.waitsForMe({ findingAsks: [{ state: 'done' }] }), false);
});

test('planWaits: «план: в Jira?» не заслоняет статус, когда разработка уже идёт (NHQ-6886)', async () => {
  const P = await import('../src/devpick.mjs');
  const planAsk = { state: 'ask' };
  for (const f of [P.planWaits, L.planWaits]) {
    assert.equal(f({ planAsk, planOpen: true, status: 'done' }), true, 'план готов, работы нет');
    for (const status of ['queued', 'preparing', 'running']) assert.equal(f({ planAsk, planOpen: true, status }), false, status);
    assert.equal(f({ planAsk, planOpen: false, status: 'done' }), false, 'разработка по плану закончилась');
    assert.equal(f({ planAsk: { state: 'published' }, planOpen: true, status: 'done' }), false);
    assert.equal(f({ status: 'done' }), false);
  }
});

test('lastTaskPlan: план из более раннего ответа, если последний без плана (NHQ-6986)', () => {
  const plan = `${L.TASK_PLAN_START}\n## Summary\nDo it\n${L.TASK_PLAN_END}`;
  assert.equal(L.lastTaskPlan([`Русский план\n${plan}`, 'Закончился поиск. План выше без изменений.']), '## Summary\nDo it');
  // свежий план важнее старого
  const plan2 = `${L.TASK_PLAN_START}\nv2\n${L.TASK_PLAN_END}`;
  assert.equal(L.lastTaskPlan([plan, plan2, 'ok']), 'v2');
  assert.equal(L.lastTaskPlan(['нет', '']), null);
  assert.equal(L.lastTaskPlan(undefined), null);
});

test('suggestPlanLine: линия плана по тексту задачи', () => {
  const { suggestPlanLine } = require('../electron/logic.cjs');
  const iss = (fields) => ({ fields: { summary: '', description: '', ...fields } });
  // название продукта HQ — не ветка: по умолчанию первая линия
  assert.deepEqual(suggestPlanLine(iss({ summary: 'Merchant ID in HQ', description: 'Show it in HQ admin' }), ['hq', 'dev']).line, 'hq');
  assert.match(suggestPlanLine(iss({ summary: 'x' }), ['hq', 'dev']).reason, /по умолчанию/);
  // метка/версия
  assert.equal(suggestPlanLine(iss({ labels: ['dev'] }), ['hq', 'dev']).line, 'dev');
  assert.equal(suggestPlanLine(iss({ fixVersions: [{ name: 'DEV' }] }), ['hq', 'dev']).line, 'dev');
  // явные упоминания ветки
  assert.equal(suggestPlanLine(iss({ description: 'Делать от ветки dev, потом MR в dev' }), ['hq', 'dev']).line, 'dev');
  assert.equal(suggestPlanLine(iss({ description: 'merge into dev' }), ['hq', 'dev']).line, 'dev');
  assert.equal(suggestPlanLine(iss({ description: 'see origin/dev and `dev` branch' }), ['hq', 'dev']).line, 'dev');
  assert.equal(suggestPlanLine(iss({ description: 'continue NHQ-5981-dev' }), ['hq', 'dev']).line, 'dev');
  assert.equal(suggestPlanLine(iss({ description: 'target branch: hq' }), ['hq', 'dev']).line, 'hq');
  // «на dev стенде» — не ветка
  assert.equal(suggestPlanLine(iss({ description: 'проверить на dev стенде' }), ['hq', 'dev']).line, 'hq');
  // свежий комментарий перевешивает описание
  const r = suggestPlanLine(iss({ description: 'ветка hq', comment: { comments: [{ body: 'нет, делаем в ветке dev' }] } }), ['hq', 'dev']);
  assert.equal(r.line, 'dev');
});

test('mdBlocks: блоки кода отдельно, с языком; отступ ограды снимается; незакрытый — до конца', async () => {
  const { mdBlocks } = await import('../src/md.mjs');
  const t = ['Из папки:', '```powershell', '& "C:\\x\\run.ps1" -Setup', '```', '1. Шаг', '   ```', '   git status', '     indented', '   ```', 'хвост'].join('\n');
  assert.deepEqual(mdBlocks(t), [
    { type: 'line', text: 'Из папки:' },
    { type: 'code', lang: 'powershell', text: '& "C:\\x\\run.ps1" -Setup' },
    { type: 'line', text: '1. Шаг' },
    { type: 'code', lang: '', text: 'git status\n  indented' },
    { type: 'line', text: 'хвост' },
  ]);
  assert.deepEqual(mdBlocks('a\n~~~\nx ``` y\n'), [{ type: 'line', text: 'a' }, { type: 'code', lang: '', text: 'x ``` y\n' }]);
  assert.deepEqual(mdBlocks('просто `код` в строке'), [{ type: 'line', text: 'просто `код` в строке' }]);
});
test('isTaskFileEdit: файл задачи в .claude/tasks своего worktree — без вопроса, остальное в .claude — спрашивать', () => {
  const roots = ['D:\\threadwork-worktrees\\NHQ-6774-hq'];
  const f = (p, tool = 'Edit') => L.isTaskFileEdit(tool, { file_path: p }, roots);
  assert.equal(f('D:\\threadwork-worktrees\\NHQ-6774-hq\\hq\\master\\.claude\\tasks\\NHQ-6774.md'), true);
  assert.equal(f('d:/threadwork-worktrees/nhq-6774-hq/.claude/tasks/NHQ-6774.md', 'Write'), true, 'регистр и слэши');
  assert.equal(f('D:/threadwork-worktrees/NHQ-6774-hq/hq/.claude/settings.json'), false, 'settings — спрашивать');
  assert.equal(f('D:/threadwork-worktrees/NHQ-6774-hq/hq/.claude/tasks/../settings.json'), false, '.. не проходит');
  assert.equal(f('D:/threadwork-worktrees/NHQ-6774-hq/hq/.claude/tasks/'), false, 'сама папка');
  assert.equal(f('D:/other/.claude/tasks/NHQ-1.md'), false, 'чужая папка');
  assert.equal(f('D:/threadwork-worktrees/NHQ-6774-hq/hq/.claude/tasks/NHQ-6774.md', 'Bash'), false, 'только правки файлов');
  assert.equal(f('.claude/tasks/NHQ-6774.md'), false, 'относительный путь');
  assert.equal(L.isTaskFileEdit('Edit', {}, roots), false);
});


test('splitLinks: голые URL и [текст](url) в ответе Claude', async () => {
  const { splitLinks } = await import('../src/links.mjs');
  assert.deepEqual(splitLinks('hq: https://git.netevia.dev/hq/hq/-/merge_requests/1019 (`NHQ-6774-hq` → `hq`)'), [
    { text: 'hq: ' },
    { text: 'https://git.netevia.dev/hq/hq/-/merge_requests/1019', url: 'https://git.netevia.dev/hq/hq/-/merge_requests/1019' },
    { text: ' (`NHQ-6774-hq` → `hq`)' },
  ]);
  // хвостовая точка и непарная скобка — не часть ссылки
  assert.deepEqual(splitLinks('MR (https://x.dev/mr/396). Дальше'), [
    { text: 'MR (' }, { text: 'https://x.dev/mr/396', url: 'https://x.dev/mr/396' }, { text: '). Дальше' },
  ]);
  assert.deepEqual(splitLinks('см. [MR 396](https://x.dev/mr/396), потом'), [
    { text: 'см. ' }, { text: 'MR 396', url: 'https://x.dev/mr/396' }, { text: ', потом' },
  ]);
  assert.deepEqual(splitLinks('без ссылок'), [{ text: 'без ссылок' }]);
  assert.deepEqual(splitLinks(''), []);
});

test('mrLinksOf и runMrs: MR запуска, без повторов; без своих — открытые MR задачи', async () => {
  const a = { ref: 'hq!1', url: 'https://g/hq/-/merge_requests/1' }, b = { ref: 'hq.tests!2', url: 'https://g/t/-/merge_requests/2' };
  assert.deepEqual(L.mrLinksOf({ kind: 'review', mrs: [a, b] }), [a, b]);
  assert.deepEqual(L.mrLinksOf({ kind: 'threads', mr: a }, [a]), [a]);
  assert.deepEqual(L.mrLinksOf({ kind: 'reviewfix', items: [{ mr: b }] }, [a]), [a, b]);
  assert.deepEqual(L.mrLinksOf({ kind: 'message' }), []);
  const { runMrs } = await import('../src/mrlinks.mjs');
  assert.deepEqual(runMrs({ key: 'NHQ-1', mrLinks: [a], approvalAsks: [{ ...a, state: 'ask' }, { ...b }] }), [a, b]);
  const issues = [{ key: 'NHQ-2', mrs: [{ ...a, state: 'merged' }, { ...b, state: 'opened' }] }, { key: 'NHQ-3', mrs: [a] }];
  assert.deepEqual(runMrs({ key: 'NHQ-2' }, issues), [b]);
  assert.deepEqual(runMrs({ key: 'NHQ-3' }, issues), [a]);
  assert.deepEqual(runMrs({ key: 'NHQ-9' }, issues), []);
  assert.deepEqual(runMrs({ key: 'NHQ-1', mrLinks: [{ ref: 'x', url: 'javascript:alert(1)' }] }), []);
});

test('findingsOf: JSON находок ревью — карточками; прочий и недописанный код — как есть', async () => {
  const { mdBlocks, findingsOf } = await import('../src/md.mjs');
  const json = JSON.stringify({ findings: [
    { severity: 'Minor', file: '', line: 0, title: 'pinned', body: 'mr-review [minor] Merge first.' },
    { severity: 'major', file: 'A.cs', line: '12', title: 'null', body: 'See mr-review [x]' },
    { severity: 'minor', title: '' },
  ] });
  const code = mdBlocks('Итог\n```json\n' + json + '\n```').find((b) => b.type === 'code');
  assert.deepEqual(findingsOf(code), [
    { severity: 'minor', file: '', line: null, title: 'pinned', body: 'Merge first.' },
    { severity: 'major', file: 'A.cs', line: 12, title: 'null', body: 'See mr-review [x]' },
  ]);
  assert.deepEqual(findingsOf({ type: 'code', lang: 'json', text: '{"findings":[]}' }), []);
  assert.equal(findingsOf({ type: 'code', lang: 'json', text: json.slice(0, 60) }), null);
  assert.equal(findingsOf({ type: 'code', lang: 'json', text: '{"a":1}' }), null);
  assert.equal(findingsOf({ type: 'code', lang: 'js', text: json }), null);
  assert.equal(findingsOf({ type: 'line', text: json }), null);
});

test('cancelledMessage: «Стоп» возвращает неотвеченное сообщение, чужую работу — нет', async () => {
  const { cancelledMessage } = await import('../src/chatcancel.mjs');
  const f = { name: 'a.png' };
  const sent = { text: 'не то', files: [f], at: 100 };
  const old = [{ t: 10, kind: 'user', text: 'раньше' }, { t: 50, kind: 'result', text: 'ответ' }];
  const mine = { t: 101, kind: 'user', text: 'не то' };
  assert.deepEqual(cancelledMessage([...old, mine, { t: 102, kind: 'tool', text: '$ dir' }], sent), { text: 'не то', files: [f] });
  assert.deepEqual(cancelledMessage(old, sent), { text: 'не то', files: [f] });
  assert.equal(cancelledMessage([...old, mine, { t: 150, kind: 'result', text: 'готово' }], sent), null);
  assert.equal(cancelledMessage([...old, mine, { t: 160, kind: 'user', text: 'Разработка задачи (hq): hq' }], sent), null);
  assert.equal(cancelledMessage([...old, mine, { t: 160, kind: 'info', text: 'Из очереди: Разработка' }], sent), null);
  assert.equal(cancelledMessage(old, undefined), null);
});

test('taskUrl: ссылка на задачу в Jira; не ключ задачи или нет адреса — пусто', async () => {
  const { taskUrl } = await import('../src/mrlinks.mjs');
  assert.equal(taskUrl('NHQ-1', 'https://j.example'), 'https://j.example/browse/NHQ-1');
  assert.equal(taskUrl('NHQ-1', 'https://j.example/'), 'https://j.example/browse/NHQ-1');
  assert.equal(taskUrl('моя сессия', 'https://j.example'), '');
  assert.equal(taskUrl('NHQ-1', ''), '');
  assert.equal(taskUrl('NHQ-1', 'javascript:alert(1)'), '');
  assert.equal(taskUrl(undefined, undefined), '');
});

test('pushWaits: незапушенные коммиты и правки без коммита; не у ревью, плана и идущего агента', async () => {
  const { pushWaits } = await import('../src/mrlinks.mjs');
  const repos = [
    { name: 'hq', branch: 'NHQ-1-hq', git: { commits: 6, unpushed: 1, uncommitted: 0, untracked: 3 } },
    { name: 'hq.tests', branch: 'NHQ-1-hq', git: { commits: 2, unpushed: 0, uncommitted: 0, untracked: 5 } },
    { name: 'core', branch: 'NHQ-1-core', git: { commits: 0, unpushed: 0, uncommitted: 2 } },
    { name: 'none', branch: 'x' },
  ];
  assert.deepEqual(pushWaits({ status: 'done', line: 'hq', repos }), [
    { name: 'hq', branch: 'NHQ-1-hq', worktree: undefined, unpushed: 1, uncommitted: 0, subDrift: [] },
    { name: 'core', branch: 'NHQ-1-core', worktree: undefined, unpushed: 0, uncommitted: 2, subDrift: [] },
  ]);
  // только сабмодуль не на пине — карточка есть (с подсказкой), но это не правки
  const drift = [{ path: 'master/hq.tests', pinned: 'f5ddc315', actual: 'd9160b3c' }];
  assert.deepEqual(pushWaits({ status: 'done', line: 'hq', repos: [{ name: 'hq', branch: 'b', worktree: 'D:\\w\\hq', git: { commits: 3, unpushed: 0, uncommitted: 0, subDrift: drift } }] }),
    [{ name: 'hq', branch: 'b', worktree: 'D:\\w\\hq', unpushed: 0, uncommitted: 0, subDrift: drift }]);
  assert.deepEqual(pushWaits({ status: 'running', line: 'hq', repos }), []);
  assert.deepEqual(pushWaits({ status: 'done', line: 'review', repos }), []);
  assert.deepEqual(pushWaits({ status: 'done', line: 'plan', repos }), []);
  assert.deepEqual(pushWaits({ status: 'done', line: 'hq', repos: [repos[1]] }), []);
  assert.deepEqual(pushWaits(null), []);
});

test('submoduleUpdateCmd: команда с путями в кавычках', async () => {
  const { submoduleUpdateCmd } = await import('../src/mrlinks.mjs');
  assert.equal(submoduleUpdateCmd('D:\\w\\NHQ-1\\hq', ['master/hq.tests', 'master/hq.tools']),
    'git -C "D:\\w\\NHQ-1\\hq" submodule update "master/hq.tests" "master/hq.tools"');
});

test('parseGitStatus: сабмодуль не на пине — не правка без коммита', () => {
  const pin = 'f5ddc315f3de4c17dc1cbb3c822a1a4d46016163';
  const out = [
    `1 .M SC.. 160000 160000 160000 ${pin} ${pin} master/hq.tests`,
    `1 .M S..U 160000 160000 160000 ${pin} ${pin} master/hq.tools`,
    `1 .M SCM. 160000 160000 160000 ${pin} ${pin} master/other`,
    `1 M. SC.. 160000 160000 160000 ${pin} aaaa master/staged`,
    '1 .M N... 100644 100644 100644 abc abc src/My File.cs',
    '2 R. N... 100644 100644 100644 abc abc R100 new.cs\told.cs',
    'u UU N... 100644 100644 100644 100644 a b c x.cs',
    '? bin/out.dll',
  ].join('\n');
  assert.deepEqual(L.parseGitStatus(out), { uncommitted: 5, untracked: 2, submodules: [{ path: 'master/hq.tests', pinned: pin }] });
  assert.deepEqual(L.parseGitStatus(''), { uncommitted: 0, untracked: 0, submodules: [] });
  assert.deepEqual(L.parseGitStatus(`1 .M SC.U 160000 160000 160000 ${pin} ${pin} sub dir\r\n`).submodules, [{ path: 'sub dir', pinned: pin }]);
});

test('ruleScope: что разрешит правило', async () => {
  const { ruleScope } = await import('../src/permrule.mjs');
  assert.equal(ruleScope('PowerShell(glab api *)'), 'все команды PowerShell, которые начинаются с «glab api»');
  assert.equal(ruleScope('Bash(git:*)'), 'все команды Bash, которые начинаются с «git»');
  assert.equal(ruleScope('PowerShell'), 'любые команды PowerShell');
  assert.equal(ruleScope('Bash(git * --force)'), 'вызовы Bash по шаблону «git * --force»');
  assert.equal(ruleScope('mcp__srv__send'), 'любые вызовы инструмента mcp__srv__send');
});

test('transitionFormFields: экран перехода в Code Review Level 1 (NHQ-6800)', () => {
  const opt = (id, value) => ({ id, value });
  const fields = {
    customfield_10325: { name: 'Remaining Estimate', schema: { type: 'any' }, operations: ['set'] },
    customfield_10557: { name: 'L1 MR Reviewer', schema: { type: 'user' }, operations: ['set'] },
    customfield_11050: { name: 'QA handoff confirmed checkboxes', schema: { type: 'array', items: 'option' }, operations: ['add', 'set', 'remove'], allowedValues: [opt('10570', 'JOB: name'), opt('10571', 'JOB: service')] },
    resolution: { name: 'Решение', required: true, schema: { type: 'resolution' }, operations: ['set'], allowedValues: [{ id: '10000', name: 'Готово' }] },
    customfield_11015: { name: 'QA handoff confirmed', schema: { type: 'option' }, operations: ['set'], allowedValues: [opt('10536', 'All Attached'), opt('10537', 'Nothing to Attach')] },
    customfield_11224: { name: 'Confirmed Sprint', schema: { type: 'number' }, operations: ['set'] },
  };
  const form = L.transitionFormFields(fields, { customfield_11015: { id: '10537', value: 'Nothing to Attach' } });
  // «Решение» подставлено «Готово», как в окне перехода Jira (NHQ-7045, NHQ-6776: resolution -> Done)
  assert.deepEqual(form.map((f) => [f.key, f.kind, f.value]), [
    ['customfield_11050', 'multi', []],
    ['resolution', 'select', '10000'],
    ['customfield_11015', 'select', '10537'],
    ['customfield_11224', 'number', ''],
  ]);

  assert.deepEqual(L.transitionFieldsPayload(form, { customfield_11050: ['10571'], customfield_11224: '12,5' }), {
    customfield_11050: [{ id: '10571' }], resolution: { id: '10000' }, customfield_11015: { id: '10537' }, customfield_11224: 12.5,
  });
  assert.deepEqual(L.transitionFieldsPayload(form, { customfield_11015: '', resolution: '' }), {});
  assert.deepEqual(L.transitionMissing(form, {}), []);
  assert.deepEqual(L.transitionMissing(form, { resolution: '' }), ['Решение']);
});

test('этапы чата задачи: план / разработка / ревью', () => {
  assert.equal(L.stageOfJob('plan'), 'план');
  assert.equal(L.stageOfJob('conflict'), 'разработка');
  assert.equal(L.stageOfJob('publish'), 'ревью');
  assert.equal(L.stageOfJob('message'), null);
  assert.deepEqual(L.withStage(['ревью'], 'план'), ['план', 'ревью']);
  assert.deepEqual(L.withStage(['план'], null), ['план']);
  // сведённый из старых запусков чат: план опубликован, был отдельный чат hq и саморевью
  const log = [{ kind: 'info', text: '— раньше отдельный чат: разработка (hq) —' }, { kind: 'info', text: '— раньше отдельный чат: саморевью —' }];
  assert.deepEqual(L.taskStages({ planAsk: { state: 'published' } }, log), ['план', 'разработка', 'ревью']);
  assert.deepEqual(L.taskStages({ planAsk: { state: 'published' } }, []), ['план']);
  assert.deepEqual(L.taskStages({ lines: ['dev'], reviewSessions: [{ ref: 'a!1' }] }, []), ['разработка', 'ревью']);
});

test('переключалка ревьюеров: кандидаты с доски и тело PUT', () => {
  const issues = [
    { assignee: 'Bob', assigneeId: 'b', reviewers: { l1: 'Ann', l1Id: 'a', l2: '', l2Id: undefined } },
    { assignee: 'Ann', assigneeId: 'a', reviewers: { l1: 'Cid', l1Id: 'c', l2: 'Bob', l2Id: 'b' } },
    { assignee: '', reviewers: {} },
  ];
  assert.deepEqual(L.reviewerCandidates(issues), [{ id: 'a', name: 'Ann' }, { id: 'b', name: 'Bob' }, { id: 'c', name: 'Cid' }]);
  assert.deepEqual(L.reviewerCandidates(), []);
  const f = ['customfield_10557', 'customfield_10558'];
  assert.deepEqual(L.reviewerFieldsPayload(f, { l1: 'a', l2: '' }), { customfield_10557: { accountId: 'a' }, customfield_10558: null });
  assert.deepEqual(L.reviewerFieldsPayload(f, { l2: 'b' }), { customfield_10558: { accountId: 'b' } });
  assert.deepEqual(L.reviewerFieldsPayload([], { l1: 'a' }), {});
});

test('needsMrSearch: «К выполнению» не ищем, но статусы после разработки с той же категорией ищем', () => {
  assert.equal(L.needsMrSearch('To Do', 'new'), false);
  assert.equal(L.needsMrSearch('Open', 'new'), false);
  assert.equal(L.needsMrSearch('Ready for Testing Dev', 'new'), true);
  assert.equal(L.needsMrSearch('Released', 'new'), true);
  assert.equal(L.needsMrSearch('In Progress', 'indeterminate'), true);
  assert.equal(L.needsMrSearch('Done', 'done'), true);
});

test('AskUserQuestion: вопросы для карточки и answers для Claude', () => {
  const input = { questions: [
    { question: 'Какой MR?', header: 'MR', multiSelect: false, options: [{ label: 'sctp!105', description: 'Код' }, { label: 'Оба' }] },
    { question: 'Что проверить?', header: 'Check', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
  ] };
  const qs = L.askQuestions(input);
  assert.deepEqual(qs.map((q) => [q.header, q.multiSelect, q.options.map((o) => o.label)]), [['MR', false, ['sctp!105', 'Оба']], ['Check', true, ['A', 'B']]]);
  assert.equal(L.describePermission('AskUserQuestion', input).title, 'Вопрос Claude');
  assert.deepEqual(L.questionInput(input, { 'Какой MR?': ['sctp!105'], 'Что проверить?': ['A', ' B ', ''] }).answers, { 'Какой MR?': 'sctp!105', 'Что проверить?': 'A, B' });
  assert.equal(L.questionInput(input, { 'Какой MR?': 'свой ответ', 'Что проверить?': [] }), null);
  assert.equal(L.questionInput({}, {}), null);
});

test('jiraMonoToMd: {{x}} из Jira wiki → `x`, блоки кода не трогает', async () => {
  const { jiraMonoToMd } = await import('../src/md.mjs');
  assert.equal(jiraMonoToMd('- Обновить {{Clients/Hqpd.Client}} в {{main}}'), '- Обновить `Clients/Hqpd.Client` в `main`');
  assert.equal(jiraMonoToMd('{{DateField = ReportDate}}'), '`DateField = ReportDate`');
  assert.equal(jiraMonoToMd('```js\nstyle={{ a: 1 }}\n```'), '```js\nstyle={{ a: 1 }}\n```');
  assert.equal(jiraMonoToMd('нет разметки'), 'нет разметки');
});

test('frontmatter: имя и описание из SKILL.md, блок «>» и кавычки', () => {
  assert.deepEqual(L.frontmatter('---\nname: send-to-review\ndescription: Sends the ticket — to review.\n---\n# x'), { name: 'send-to-review', description: 'Sends the ticket — to review.' });
  assert.deepEqual(L.frontmatter('\uFEFF---\r\nname: "a"\r\ndescription: >\r\n  line one\r\n  line two\r\nmodel: haiku\r\n---\r\n'), { name: 'a', description: 'line one line two', model: 'haiku' });
  assert.deepEqual(L.frontmatter('# без заголовка'), {});
});

test('skills.list: имена из init, описания — проект, личные, плагины, синхронизированные', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-skills-'));
  const put = (p, t) => { fs.mkdirSync(path.dirname(path.join(tmp, p)), { recursive: true }); fs.writeFileSync(path.join(tmp, p), t); };
  const sk = (d) => `---\nname: x\ndescription: ${d}\n---\n`;
  put('home/.claude/skills/send-to-review/SKILL.md', sk('личный'));
  put('home/.claude/commands/fix.md', sk('команда'));
  put('proj/.claude/skills/task-next/SKILL.md', sk('проект'));
  put('proj/.claude/skills/send-to-review/SKILL.md', sk('проект важнее'));
  put('plug/skills/api-testing/SKILL.md', sk('плагин'));
  put('home/.claude/skills/synced/b1/manifest.json', JSON.stringify({ skills: [{ name: 'docs', description: 'синхр' }] }));
  const list = require('../electron/skills.cjs').list;
  const init = ['send-to-review', 'task-next', 'fix', 'postman:api-testing', 'anthropic-skills:docs', 'verify'];
  assert.deepEqual(list({ skills: init, plugins: [{ name: 'postman', path: path.join(tmp, 'plug') }], cwd: path.join(tmp, 'proj') }, path.join(tmp, 'home')), [
    { name: 'send-to-review', description: 'проект важнее' },
    { name: 'task-next', description: 'проект' },
    { name: 'fix', description: 'команда' },
    { name: 'postman:api-testing', description: 'плагин' },
    { name: 'anthropic-skills:docs', description: 'синхр' },
    { name: 'verify', description: '' },
  ]);
  // без init — всё, что нашлось в файлах
  assert.ok(list({}, path.join(tmp, 'home')).some((x) => x.name === 'send-to-review'));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('slashQuery и filterSkills: подсказка по «/»', async () => {
  const { slashQuery, filterSkills } = await import('../src/skillpick.mjs');
  assert.equal(slashQuery('/'), '');
  assert.equal(slashQuery('/mr-r'), 'mr-r');
  assert.equal(slashQuery('/mr-review 1006'), null); // имя уже выбрано
  assert.equal(slashQuery('привет /x'), null);
  const list = [
    { name: 'code-review-queue', description: 'review queue' },
    { name: 'anthropic-skills:mr-review2', description: 'background review' },
    { name: 'mr-review-batch', description: 'all MRs' },
    { name: 'send-to-review', description: 'Jira' },
  ];
  assert.deepEqual(filterSkills(list, 'mr').map((x) => x.name), ['anthropic-skills:mr-review2', 'mr-review-batch']);
  assert.deepEqual(filterSkills(list, 'review').map((x) => x.name), ['code-review-queue', 'anthropic-skills:mr-review2', 'mr-review-batch', 'send-to-review']);
  assert.deepEqual(filterSkills(list, 'jira').map((x) => x.name), ['send-to-review']);
  assert.equal(filterSkills(list, '').length, 4);
});

test('Slack: люди без ботов и поиск ревьюера — прошлый выбор, почта, единственное имя', () => {
  const people = L.slackPeople([
    { id: 'U1', profile: { real_name: 'Ivan Petrov', email: 'ip@x.com' } },
    { id: 'U2', real_name: 'Anna Li' },
    { id: 'U3', real_name: 'Anna Li' },
    { id: 'B1', real_name: 'Bot', is_bot: true },
    { id: 'U4', real_name: 'Gone', deleted: true },
    { id: 'USLACKBOT', real_name: 'Slackbot' },
  ]);
  assert.deepEqual(people.map((p) => p.id).sort(), ['U1', 'U2', 'U3']);
  assert.equal(L.matchSlackUser(people, { email: 'IP@x.com', name: 'Другое Имя' }), 'U1');
  assert.equal(L.matchSlackUser(people, { name: ' ivan  petrov ' }), 'U1');
  assert.equal(L.matchSlackUser(people, { name: 'Anna Li' }), ''); // двое с одним именем — выбирает человек
  assert.equal(L.matchSlackUser(people, { savedId: 'U3', name: 'Anna Li' }), 'U3');
  assert.equal(L.matchSlackUser(people, { savedId: 'U4', email: '', name: '' }), '');
});

test('Slack: экранирование и ошибки', () => {
  assert.equal(L.slackEscape('a <b> & c'), 'a &lt;b&gt; &amp; c');
  assert.match(L.slackErrorText('users.list', { error: 'missing_scope', needed: 'users:read' }), /users:read/);
  assert.match(L.slackErrorText('auth.test', { error: 'invalid_auth' }), /настройках/);
});

test('Slack: кнопка и текст сообщения ревьюеру', async () => {
  const { canAskReview, currentReviewer, reviewMessage } = await import('../src/slackmsg.mjs');
  const mr = (o) => ({ state: 'opened', ref: 'hq!1', target_branch: 'hq', url: 'https://g/1', ...o });
  const i = { key: 'NHQ-1', summary: 'Отчёт', url: 'https://j/NHQ-1', level: 2, assignedToMe: true, reviewers: { l1: 'A', l1Id: 'a', l2: 'B', l2Id: 'b' },
    mrs: [mr(), mr({ ref: 'hq!2', target_branch: 'dev', url: 'https://g/2', draft: true }), mr({ ref: 'hq!3', state: 'merged', url: 'https://g/3' })] };
  assert.deepEqual(currentReviewer(i), { id: 'b', name: 'B', me: false });
  assert.equal(canAskReview(i), true);
  assert.equal(canAskReview({ ...i, level: null }), false);
  assert.equal(canAskReview({ ...i, assignedToMe: false }), false);
  assert.equal(canAskReview({ ...i, mrs: [i.mrs[2]] }), false);
  assert.equal(canAskReview({ ...i, reviewers: { ...i.reviewers, meL2: true } }), false);
  const text = reviewMessage(i);
  assert.match(text, /NHQ-1 «Отчёт» \(Code Review Level 2\)/);
  assert.match(text, /hq!1 → hq: https:\/\/g\/1/);
  assert.match(text, /hq!2 → dev \(draft\): https:\/\/g\/2/);
  assert.doesNotMatch(text, /hq!3/);
});

test('reviewAskMode: замечания на решение — с третьего раунда или всегда по галочке, саморевью — нет', () => {
  assert.equal(L.reviewAskMode({ rounds: 0 }), false);
  assert.equal(L.reviewAskMode({ rounds: 2 }), true);
  assert.equal(L.reviewAskMode({ rounds: 0, askFindings: true }), true);
  assert.equal(L.reviewAskMode({ self: true, rounds: 3, askFindings: true }), false);
  assert.equal(L.reviewAskMode(), false);
});

test('missingToolMessage: ENOENT — понятный текст с командой установки, прочие ошибки — null', () => {
  const enoent = Object.assign(new Error('spawn glab ENOENT'), { code: 'ENOENT' });
  const msg = L.missingToolMessage('glab', enoent);
  assert.match(msg, /^glab не найден/);
  assert.match(msg, /winget install glab\.glab/);
  assert.match(msg, /перезапустите ThreadWork/);
  assert.doesNotMatch(L.missingToolMessage('node', enoent), /winget/);
  assert.equal(L.missingToolMessage('glab', Object.assign(new Error('x'), { code: 1 })), null);
  assert.equal(L.missingToolMessage('glab', null), null);
});

test('parseRegValue и mergePath: дописать недостающие папки из сохранённого PATH Windows', () => {
  const out = '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin;C:\\Users\\u\\AppData\\Local\\Programs\\glab\r\n\r\n';
  assert.equal(L.parseRegValue(out), '%USERPROFILE%\\bin;C:\\Users\\u\\AppData\\Local\\Programs\\glab');
  assert.equal(L.parseRegValue('ERROR: The system was unable to find the specified registry key or value.'), '');
  const merged = L.mergePath('C:\\Windows;C:\\Git\\cmd\\', ['C:\\windows\\;C:\\Git\\cmd', L.parseRegValue(out)], { UserProfile: 'C:\\Users\\u' });
  assert.equal(merged, 'C:\\Windows;C:\\Git\\cmd\\;C:\\Users\\u\\bin;C:\\Users\\u\\AppData\\Local\\Programs\\glab');
  assert.equal(L.mergePath('C:\\A', ['', 'c:\\a\\'], {}), 'C:\\A');
  assert.equal(L.mergePath('C:\\A', ['%NOPE%\\x'], {}), 'C:\\A;%NOPE%\\x');
});

test('один MR у нескольких задач: второе ревью не запускается', () => {
  const { splitSharedReviews } = require('../electron/logic.cjs');
  const hq = { ref: 'hq!1082', url: 'https://g/hq/1082', sha: 'aaa' };
  const tests = { ref: 'hq.tests!438', url: 'https://g/tests/438', sha: 'bbb' };
  const running = { id: 'review:NHQ-1', key: 'NHQ-1', status: 'running', reviewUrls: [hq.url] };
  // идёт в другом чате — пропускаем только этот MR
  let s = splitSharedReviews([hq, tests], [running], 'review:NHQ-2');
  assert.deepEqual(s.todo, [tests]);
  assert.deepEqual(s.shared, [{ ref: 'hq!1082', id: 'review:NHQ-1', key: 'NHQ-1', why: 'running' }]);
  // свой чат и законченное ревью без вопросов не мешают
  assert.equal(splitSharedReviews([hq], [running], 'review:NHQ-1').todo.length, 1);
  assert.equal(splitSharedReviews([hq], [{ ...running, status: 'done' }], 'review:NHQ-2').todo.length, 1);
  // саморевью в очереди чата задачи
  s = splitSharedReviews([hq], [{ id: 'NHQ-1', key: 'NHQ-1', status: 'running', queue: [{ job: { kind: 'review', mrs: [hq] } }] }], 'NHQ-2');
  assert.equal(s.shared[0].why, 'running');
  // ждёт решения: тот же коммит — не дублируем, новый коммит или неизвестный sha — ревью нужно
  const asked = { id: 'review:NHQ-1', key: 'NHQ-1', status: 'done', approvalAsks: [{ url: hq.url, sha: 'aaa', state: 'ask' }] };
  assert.equal(splitSharedReviews([hq], [asked], 'x').shared[0].why, 'asked');
  assert.equal(splitSharedReviews([{ ...hq, sha: 'ccc' }], [asked], 'x').todo.length, 1);
  assert.equal(splitSharedReviews([{ ...hq, sha: '' }], [{ ...asked, approvalAsks: [{ url: hq.url, sha: '', state: 'ask' }] }], 'x').todo.length, 1);
  assert.equal(splitSharedReviews([hq], [{ ...asked, approvalAsks: [{ url: hq.url, sha: 'aaa', state: 'approved' }] }], 'x').todo.length, 1);
});

test('карточка задачи показывает ревью её MR из чата другой задачи', async () => {
  const { reviewRunFor } = await import('../src/mrlinks.mjs');
  const mrs = [{ url: 'u1' }];
  const own = { key: 'A', line: 'review', status: 'done' };
  const active = { key: 'B', line: 'review', status: 'running', reviewUrls: ['u1'] };
  const asks = { key: 'C', line: 'review', status: 'done', approvalAsks: [{ url: 'u1', state: 'ask' }] };
  assert.equal(reviewRunFor([own, asks, active], 'A', mrs), active);
  assert.equal(reviewRunFor([own, asks], 'A', mrs), asks);
  assert.equal(reviewRunFor([own, { ...active, reviewUrls: ['u2'] }], 'A', mrs), own);
  assert.equal(reviewRunFor([], 'A', mrs), null);
});

test('401 от GitLab при рабочем входе не выдаётся за «не авторизован»', () => {
  const { isGitlab401, gitlabDeniedText } = require('../electron/logic.cjs');
  assert.ok(isGitlab401('glab: 401 Unauthorized (HTTP 401)'));
  assert.ok(!isGitlab401('glab: 404 Not Found (HTTP 404)'));
  assert.match(gitlabDeniedText('401 Unauthorized'), /вход в glab рабочий/);
});

test('tempoErrorText: без HTML шлюза, из JSON — только сообщения', () => {
  assert.equal(L.tempoErrorText(502, '<!DOCTYPE HTML PUBLIC "x"><HTML>'), 'Tempo временно недоступен (502)');
  assert.equal(L.tempoErrorText(403, '<html><body>no</body></html>'), 'Tempo 403');
  assert.equal(L.tempoErrorText(400, '{"errors":[{"message":"Bad date"}]}'), 'Tempo 400: Bad date');
  assert.equal(L.tempoErrorText(401, 'Unauthorized'), 'Tempo 401: Unauthorized');
  assert.ok(!L.isTempoTransient(500) && L.isTempoTransient(0));
});

test('tempo.addWorklog: после 502 проверяет запись и не списывает дважды', async (t) => {
  const storePath = require.resolve('../electron/store.cjs');
  const tempoPath = require.resolve('../electron/tempo.cjs');
  const old = { store: require.cache[storePath], tempo: require.cache[tempoPath], fetch: global.fetch };
  t.after(() => {
    global.fetch = old.fetch;
    for (const [p, m] of [[storePath, old.store], [tempoPath, old.tempo]]) { if (m) require.cache[p] = m; else delete require.cache[p]; }
  });
  require.cache[storePath] = { id: storePath, filename: storePath, loaded: true, exports: { getSecret: () => 'x', getSettings: () => ({}) } };
  delete require.cache[tempoPath];
  const tempo = require('../electron/tempo.cjs');
  tempo.RETRY_MS.fill(0);

  const attrs = { results: [{ key: '_A_', name: 'Activity', type: 'STATIC_LIST', values: ['ClaudeAIResearch', 'ClaudeAICodereview', 'ClaudeAIDevelopment', 'ClaudeAITesting'],
    names: { ClaudeAIResearch: 'Claude AI Research', ClaudeAICodereview: 'Claude AI Code review', ClaudeAIDevelopment: 'Claude AI Development', ClaudeAITesting: 'Claude AI Testing' } }] };
  let log, calls, onWrite, listDown;
  const reply = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  global.fetch = async (url, { method, body }) => {
    const path = String(url).replace('https://api.tempo.io/4', '');
    calls.push(method);
    if (path.startsWith('/work-attributes')) return reply(200, attrs);
    if (method !== 'GET') return onWrite(method, JSON.parse(body));
    if (listDown && calls.some((c) => c !== 'GET')) return reply(502, '<HTML>');
    return reply(200, /^\/worklogs\/\d+/.test(path) ? log[0] : { results: log });
  };
  const save = (b) => { log = [{ tempoWorklogId: 7, issue: { id: b.issueId }, author: { accountId: 'me' }, startDate: b.startDate, timeSpentSeconds: b.timeSpentSeconds, attributes: { values: b.attributes } }]; };
  const start = (write, prev = []) => { log = prev; calls = []; onWrite = write; listDown = false; };
  const item = { issueId: 1, accountId: 'me', seconds: 360, date: '2026-12-30', description: 'r', activity: 'review' };
  const count = (m) => calls.filter((c) => c === m).length;

  start((m, b) => { save(b); return reply(502, '<HTML>'); }); // POST сохранился, ответ потерян
  assert.equal((await tempo.addWorklog(item)).tempoWorklogId, 7);
  assert.equal(count('POST'), 1);

  start(() => reply(502, '<HTML>')); // POST не сохранился
  await assert.rejects(tempo.addWorklog(item), /\(502\).*время не списано/);
  assert.equal(count('POST'), 1);

  start(() => { listDown = true; return reply(502, '<HTML>'); }); // проверить не удалось
  await assert.rejects(tempo.addWorklog(item), /Неизвестно, сохранилась ли запись/);

  start((m, b) => { save(b); return reply(502, '<HTML>'); });
  save({ issueId: 1, startDate: item.date, timeSpentSeconds: 600, attributes: [{ key: '_A_', value: 'ClaudeAICodereview' }] });
  const w = await tempo.addWorklog(item); // PUT: повторы не удваивают время
  assert.equal(w.merged, true);
  assert.equal(log[0].timeSpentSeconds, 960);
  assert.equal(count('PUT'), 3);

  start(() => reply(502, '<HTML>'));
  await assert.rejects(tempo.addWorklog({ ...item, activity: 'fill' }), /Неизвестно/);
  assert.equal(count('POST'), 1);

  start(() => reply(400, '{"errors":[{"message":"Bad"}]}'));
  await assert.rejects(tempo.addWorklog(item), { message: 'Tempo 400: Bad' });
});

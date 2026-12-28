import React, { useEffect, useMemo, useState } from 'react';
import PlanModal from './Plan.jsx';
import { issueSearchText, matchesQuery } from './search.mjs';
import { runJobLabel, taskRunOf, planActive, isActive } from './runlabel.mjs';
import { ClaudeTimeBox, MyKindSelect, kindLabel } from './Time.jsx';
import { estimateRoomMin, fmtHM, pendingByKey } from './timemath.mjs';
import { jiraMonoToMd } from './md.mjs';
import { canAskReview, currentReviewer, reviewMessage } from './slackmsg.mjs';
import { api, Bar, Chip, Modal, open, fmtDur, mrStatus, mrForRunner, RUN_STATUS, SelfReviewButton, OpenAllMrsButton, FixReviewButton, reviewFindings, reviewerThreads, plural, renderMd, CopyBtn, mdPlainAll } from './ui.jsx';

const SEV_ORDER = ['critical', 'major', 'minor', 'trivial'];
function FindingsChip({ i }) {
  const f = reviewFindings(i);
  if (!f.total) return null;
  const sev = SEV_ORDER.filter((s) => f.bySeverity[s]).map((s) => `${f.bySeverity[s]} ${s}`).join(', ');
  const parts = [f.human && `людей: ${f.human}`, f.mrReview && `mr-review: ${f.mrReview}`].filter(Boolean).join(' · ');
  return (
    <Chip tone="bad" title={`${parts}${sev ? ` (${sev})` : ''}`}>
      {f.total} {plural(f.total, 'замечание', 'замечания', 'замечаний')} ревью{f.bySeverity.critical || f.bySeverity.major ? ` · ${(f.bySeverity.critical || 0) + (f.bySeverity.major || 0)} critical/major` : ''}
    </Chip>
  );
}

const FILTERS = {
  readyConflict: (i) => i.hints.some((h) => h.code === 'ready_but_conflict'),
  humanTodo: (i) => i.assignedToMe && i.mrs.some((m) => m.author && (m.author.todo.length || m.author.general.length)),
  mismatch: (i) => i.assignedToMe && i.hints.some((h) => h.code !== 'ready_but_conflict'),
  overEstimate: (i) => i.assignedToMe && i.time.over && i.statusCategory !== 'done',
  // и закрытые тоже: в них, как и в «День до нормы», время списать можно
  hasRoom: (i, room) => i.assignedToMe && room(i) > 0,
};

export default function Board({ state, runsByKey, settings, focus, go }) {
  const [q, setQ] = useState('');
  const [onlyMine, setOnlyMine] = useState(true);
  const [stat, setStat] = useState(null);
  const [sel, setSel] = useState(null);
  const [startFor, setStartFor] = useState(null);
  const [planOpen, setPlanOpen] = useState(false);

  // несписанное время Claude тоже съест оценку — запас считается за его вычетом, как в «День до нормы»
  const [pendingMin, setPendingMin] = useState({});
  useEffect(() => {
    const upd = (l) => setPendingMin(pendingByKey(l.pending));
    api.timeList().then(upd);
    return api.onTime(upd);
  }, []);
  const room = (i) => estimateRoomMin(i.time, pendingMin[i.key]);

  useEffect(() => { if (focus?.key) setSel(focus.key); if (focus?.plan) setPlanOpen(true); }, [focus]);

  if (state.error && !state.data) return <div className="scroll"><div className="err">{state.error}</div></div>;
  if (!state.data) return <div className="empty">Загружаю доску…</div>;
  const { columns, issues, summary, people = [] } = state.data;

  const visible = issues.filter((i) => {
    if (onlyMine && !i.assignedToMe) return false;
    if (stat && !FILTERS[stat](i, room)) return false;
    if (q && !matchesQuery(issueSearchText(i), q)) return false;
    return true;
  });
  const selIssue = issues.find((i) => i.key === sel);

  return (
    <>
      <div className="scroll">
        {state.error && <div className="err">Последнее обновление не удалось: {state.error}</div>}
        <div className="stats">
          <Stat id="readyConflict" n={summary.readyConflict} tone="bad" stat={stat} setStat={setStat}>Ready to merge, но конфликт</Stat>
          <Stat id="humanTodo" n={summary.humanTodo} tone="warn" stat={stat} setStat={setStat}>замечаний людей ждут меня</Stat>
          <Stat id="mismatch" n={summary.mismatch} stat={stat} setStat={setStat}>статус в Jira не совпадает с MR</Stat>
          <Stat id="overEstimate" n={summary.overEstimate} tone="bad" stat={stat} setStat={setStat}>задач сверх оценки</Stat>
          <Stat id="hasRoom" n={issues.filter((i) => FILTERS.hasRoom(i, room)).length} stat={stat} setStat={setStat}
            title="Мои задачи, где оценка больше, чем уже списано в Jira плюс несписанное время Claude. Задачи без оценки не входят">задач с запасом для списания</Stat>
        </div>
        <div className="toolbar">
          <input type="search" placeholder="Поиск: ключ, название, статус, исполнитель, MR" title="Несколько слов — ищутся все сразу. Esc — очистить" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setQ(''); }} style={{ width: 300 }} />
          <div className="seg">
            <button className={onlyMine ? 'on' : ''} onClick={() => setOnlyMine(true)}>Мои</button>
            <button className={!onlyMine ? 'on' : ''} onClick={() => setOnlyMine(false)}>Вся доска</button>
          </div>
          {stat && <button className="small" onClick={() => setStat(null)}>Сбросить фильтр</button>}
          {(() => {
            // мои задачи в статусе Open без MR — их Claude раскладывает на параллельные волны
            const n = issues.filter((i) => i.assignedToMe && i.statusCategory === 'new' && !i.level && !i.mrs.length && !/ready|testing|released/i.test(i.status || '')).length;
            return n > 0 && (
              <button className="small" title="Claude проанализирует твои Open-задачи и предложит, какие разрабатывать параллельно" onClick={() => setPlanOpen(true)}>
                🧩 Анализ Open-задач ({n})
              </button>
            );
          })()}
          <span className="spacer" />
          <span className="muted small">{visible.length} из {issues.length}</span>
        </div>
        <div className="board">
          {columns.map((c) => {
            const list = visible.filter((i) => c.statusIds.includes(i.statusId));
            return (
              <div className="col" key={c.name}>
                <h4><span>{c.name}</span><span className="count">{list.length}</span></h4>
                {list.map((i) => (
                  <Card key={i.key} i={i} room={stat === 'hasRoom' ? room(i) : 0} sel={sel === i.key} runs={runsByKey[i.key] || []}
                    onOpen={() => setSel(sel === i.key ? null : i.key)} onStart={() => setStartFor(i)} go={go} />
                ))}
              </div>
            );
          })}
        </div>
      </div>
      {selIssue && (
        <IssuePanel i={selIssue} people={people} runs={runsByKey[selIssue.key] || []}
          onClose={() => setSel(null)} onStart={() => setStartFor(selIssue)} go={go} />
      )}
      {startFor && <StartDialog issue={startFor} settings={settings} planRun={taskRunOf(runsByKey[startFor.key])} onClose={() => setStartFor(null)} go={go} />}
      {planOpen && <PlanModal settings={settings} onClose={() => setPlanOpen(false)} go={go} />}
    </>
  );
}

function Stat({ id, n, tone, stat, setStat, title, children }) {
  return (
    <button className={`stat ${stat === id ? 'on' : ''}`} title={title} onClick={() => setStat(stat === id ? null : id)}>
      <b className={n && tone ? tone : ''}>{n}</b><span className="muted small">{children}</span>
    </button>
  );
}

function Card({ i, room, sel, runs, onOpen, onStart, go }) {
  const conflictMrs = i.mrs.filter((m) => m.mine && m.blockers.some((b) => b.code === 'conflict'));
  const waiting = runs.find((r) => r.needsAnswer);
  const activeRun = waiting || runs.find((r) => ['running', 'preparing', 'queued'].includes(r.status)) || runs[0];
  const canStart = canStartDev(i);
  const hasFindings = i.assignedToMe && reviewFindings(i).total > 0;
  // кнопке «Исправить замечания» хватает и тредов Duo / отвеченного саморевью — они не входят в hasFindings
  const canFix = i.assignedToMe && reviewerThreads(i).length > 0;
  const state = cardState(i, conflictMrs, hasFindings, waiting);
  // план — на карточке задач, до которых ещё не дошла разработка (в панели задачи кнопка есть всегда);
  // чужие MR задачи (тесты hq.tests, MR коллег) не значат, что моя разработка началась (NHQ-7067)
  const canPlan = i.statusCategory !== 'done' && !hasMyMr(i);
  return (
    <div className={`card ${sel ? 'sel' : ''} ${state ? `st-${state}` : ''}`} onClick={onOpen}>
      <div className="head">
        <span className="key">{i.key}</span>
        <span className="faint xs">{i.priority}{!i.assignedToMe && i.assignee ? ` · ${i.assignee}` : ''}</span>
      </div>
      <div className="sum">{i.summary}</div>
      <Bar percent={i.time.percent} over={i.time.over} />
      <span className={`xs ${i.time.over ? 'bad' : 'muted'}`}>{i.time.label}{room > 0 && <span className="ok"> · запас {fmtHM(room)}</span>}</span>
      {i.mrs.length > 0 && (
        <div className="mrs">
          {i.mrs.map((m) => {
            const [tone, text] = mrStatus(m);
            return (
              <div className="mrrow" key={m.id}>
                <span className="mr-ref">{m.ref} <span className="faint">→{m.target_branch}</span></span>
                <span className={`mr-st ${tone === 'neu' ? 'muted' : tone === 'acc' ? 'violet' : tone}`} title={statusHint(m, text)}>{text}</span>
              </div>
            );
          })}
        </div>
      )}
      <div>
        {i.assignedToMe && <FindingsChip i={i} />}
        {i.hints.map((h) => <Chip key={h.code} tone="warn" title="Открыть задачу, чтобы сменить статус">{h.text}</Chip>)}
        {activeRun && (activeRun.needsAnswer ? (
          <Chip tone="bad" title={(activeRun.questions || []).join('\n')} onClick={() => go('dev', { id: activeRun.id })}>
            ❓ Claude ждёт ответа
          </Chip>
        ) : (
          <Chip tone={RUN_STATUS[activeRun.status]?.[0]} onClick={() => go('dev', { id: activeRun.id })}>
            Claude ({runJobLabel(activeRun)}): {RUN_STATUS[activeRun.status]?.[1]}
          </Chip>
        ))}
      </div>
      {(conflictMrs.length > 0 || canStart || canFix || canPlan || canAskReview(i)) && (
        <div className="cardacts">
          {canFix && <FixReviewButton i={i} runs={runs} go={go} />}
          {!canFix && conflictMrs.slice(0, 1).map((m) => (
            <button key={m.id} className="small" onClick={(e) => { e.stopPropagation(); resolveConflict(m, i, go); }}>Разрешить конфликт</button>
          ))}
          {canAskReview(i) && <SlackReviewButton key={i.key} i={i} go={go} />}
          {canPlan && <PlanButton small i={i} run={taskRunOf(runs)} go={go} />}
          {canStart && !conflictMrs.length && <StartButton small runs={runs} onStart={onStart} />}
        </div>
      )}
    </div>
  );
}

/**
 * Состояние для цветной полосы слева: bad — конфликт, замечания ревью или Claude ждёт ответа;
 * warn — статус в Jira не совпадает с MR; ok — все открытые MR одобрены без блокеров (или всё смержено).
 */
function cardState(i, conflictMrs, hasFindings, waiting) {
  if (conflictMrs.length || hasFindings || waiting) return 'bad';
  if (i.assignedToMe && i.hints.length) return 'warn';
  const open = i.mrs.filter((m) => m.state === 'opened');
  if (i.mrs.length && open.every((m) => m.approvedOk && !m.blockers.length)) return 'ok';
  return '';
}

/** Полный текст статуса MR для подсказки: короткая подпись на карточке + кто ревьюил и кто апрувнул. */
function statusHint(m, text) {
  const a = m.author;
  const parts = [text];
  if (a?.state === 'clean' || a?.state === 'resolved') {
    parts[0] = `${a.state === 'clean' ? 'ревью без замечаний' : 'все замечания решены'}, ждёт апрува`;
  }
  if (a?.reviewers?.length) parts.push(`ревьюеры: ${a.reviewers.join(', ')}`);
  if (m.approvedBy?.length) parts.push(`апрув: ${m.approvedBy.join(', ')}`);
  return parts.join(' · ');
}

/**
 * Почему разработку начинать нельзя, по чату задачи: план ещё составляется или в нём вопросы. null — можно открыть окно
 * запуска (готовый план есть или его надо искать в Jira — окно проверит и без плана не запустит).
 */
function planBlocked(run) {
  if (!run) return null;
  if (planActive(run)) return 'План задачи ещё составляется — дождись его';
  if ((run.kind === 'plan' && run.needsAnswer) || run.planAsk?.state === 'draft') return 'В плане задачи остались вопросы — ответь на них в чате задачи';
  return null;
}

/** Агент уже работает по задаче (не над планом) или ждёт ответа — как devBusy в logic.cjs. */
function devBusy(runs) {
  const r = taskRunOf(runs);
  if (!r || r.kind === 'plan' || !(r.needsAnswer || isActive(r))) return null;
  return r.needsAnswer ? `Claude ждёт ответа в чате задачи (${runJobLabel(r)})` : `Claude уже работает по задаче (${runJobLabel(r)}) — открой её чат`;
}

/** «В разработку»: по плану задачи, без плана не запускается; пока разработка идёт — неактивна. */
function StartButton({ runs, onStart, small }) {
  const blocked = devBusy(runs) || planBlocked(taskRunOf(runs));
  return (
    <button className={small ? 'small' : undefined} disabled={!!blocked}
      title={blocked || 'Разработка по плану задачи (из чата задачи или из комментария в Jira) — в том же чате и той же сессии Claude. Без плана не запускается.'}
      onClick={(e) => { e.stopPropagation(); onStart(); }}>▶ {small ? 'В разработку' : 'Запустить разработку'}</button>
  );
}

/**
 * «Составить план»: для любой задачи, в том числе без кода. План строится по коду линии — origin/hq или origin/dev,
 * а не по ветке, открытой в клоне; линию подсказывает текст задачи, человек выбирает. В Jira план уходит только по кнопке в чате.
 */
function PlanButton({ i, run, go, small }) {
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState(null); // { lines, line, reason } — окно выбора линии
  const active = planActive(run);
  const hasPlan = !!run?.planAsk;
  async function launch(line) {
    setBusy(true);
    try { const r = await api.devStartPlan(i.key, i.summary, line); setPick(null); go('dev', { id: r.id }); } catch (e) { alert(e.message); } finally { setBusy(false); }
  }
  async function start(e) {
    e?.stopPropagation();
    if (run?.planAsk?.state === 'published' && !confirm(`План ${i.key} уже опубликован в Jira. Составить новый? Готовый план можно будет опубликовать вместо старого комментария или новым комментарием.`)) return;
    setBusy(true);
    let s;
    try { s = await api.devSuggestPlanLine(i.key); } catch (err) { s = null; console.warn(err); }
    setBusy(false);
    if (s?.lines?.length > 1) setPick({ ...s, suggested: s.line });
    else launch(s?.line || undefined);
  }
  const cls = small ? 'small' : undefined;
  if (active) return <button className={cls} onClick={(e) => { e.stopPropagation(); go('dev', { id: run.id }); }}>📝 {small ? 'План…' : 'План составляется…'}</button>;
  return (
    <>
      <button className={cls} disabled={busy} title="Claude читает задачу, вики и код линии hq или dev (свежий origin, только чтение) и составляет план. Готовый план публикуется комментарием в Jira только по твоей кнопке в чате." onClick={start}>📝 {busy && !pick ? '…' : small ? (hasPlan ? 'План заново' : 'План') : hasPlan ? 'Составить план заново' : 'Составить план'}</button>
      {pick && (
        <span onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
          <Modal onClose={() => setPick(null)}>
            <h3>План {i.key}: от какой линии?</h3>
            <p className="small">Claude читает свежий код линии с origin (ветки линии из настроек проекта) в отдельной папке — не то, что сейчас открыто в клоне.</p>
            <div style={{ display: 'flex', gap: 6, margin: '8px 0' }}>
              {pick.lines.map((l) => <Chip key={l} tone={pick.line === l ? 'acc' : 'neu'} onClick={() => setPick({ ...pick, line: l })}>{l}</Chip>)}
            </div>
            <div className="xs muted">Подсказка по задаче: {pick.suggested} — {pick.reason}</div>
            <div style={{ display: 'flex', gap: 8, marginTop: 12, justifyContent: 'flex-end' }}>
              <button onClick={() => setPick(null)}>Отмена</button>
              <button className="primary" disabled={busy} onClick={() => launch(pick.line)}>Составить план от {pick.line}</button>
            </div>
          </Modal>
        </span>
      )}
    </>
  );
}

/** «Ревьюеру в Slack»: окно с получателем и текстом; сообщение уходит только по кнопке «Отправить». */
function SlackReviewButton({ i, go }) {
  const [show, setShow] = useState(false);
  const [sent, setSent] = useState(false);
  const rv = currentReviewer(i);
  return (
    <>
      <button className="small" title={`Личное сообщение в Slack со ссылками на MR — ревьюеру L${i.level}${rv.name ? `: ${rv.name}` : ''}. Перед отправкой покажу текст.`}
        onClick={(e) => { e.stopPropagation(); setShow(true); }}>{sent ? '✓ Отправлено в Slack' : '💬 Ревьюеру в Slack'}</button>
      {show && (
        <span onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
          <SlackReviewDialog i={i} reviewer={rv} go={go} onClose={() => setShow(false)} onSent={() => { setSent(true); setShow(false); }} />
        </span>
      )}
    </>
  );
}

function SlackReviewDialog({ i, reviewer, go, onClose, onSent }) {
  const [text, setText] = useState(() => reviewMessage(i));
  const [to, setTo] = useState(null); // { configured, people }
  const [userId, setUserId] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    let alive = true;
    api.slackRecipients({ id: reviewer.id, name: reviewer.name })
      .then((r) => { if (alive) { setTo(r); setUserId(r.userId); } }, (e) => alive && setErr(e.message));
    return () => { alive = false; };
  }, []);
  async function send() {
    setBusy(true); setErr('');
    try { await api.slackSend(userId, text, reviewer.id); onSent(); } catch (e) { setErr(e.message); setBusy(false); }
  }
  return (
    <Modal onClose={onClose}>
      <h3>{i.key}: сообщение ревьюеру</h3>
      <div className="grid2 small">
        <span className="muted">Ревьюер L{i.level}</span><span>{reviewer.name || 'не указан в Jira'}</span>
        <span className="muted">Кому в Slack</span>
        <span>
          {!to && !err && <span className="muted">ищу в Slack…</span>}
          {to?.configured && (
            <select value={userId} disabled={busy} onChange={(e) => setUserId(e.target.value)}>
              <option value="">— выберите —</option>
              {to.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          {to && !to.configured && <span>токен не задан — <button className="link" onClick={() => { onClose(); go('settings'); }}>добавить в настройках</button> или скопировать текст</span>}
        </span>
      </div>
      <textarea rows="8" style={{ width: '100%', boxSizing: 'border-box', marginTop: 10 }} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />
      {err && <div className="err" style={{ margin: '10px 0 0' }}>{err}</div>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, marginTop: 12 }}>
        <CopyBtn text={text} label="Копировать текст" />
        <button onClick={onClose}>Отмена</button>
        <button className="primary" disabled={busy || !userId || !text.trim()} onClick={send}>{busy ? 'Отправляю…' : 'Отправить'}</button>
      </div>
    </Modal>
  );
}

/**
 * Есть ли у задачи мой MR (я автор в GitLab). Чужие MR кнопки плана и разработки не прячут. Смерженный мой MR тоже,
 * если задача снова открыта или в работе (переоткрыта): разработка пойдёт в новой ветке.
 */
function hasMyMr(i) {
  const again = !i.level && !/ready|testing|released/i.test(i.status || '');
  return i.mrs.some((m) => m.mine && !(m.state === 'merged' && again));
}

/** Запуск разработки — только для моих задач, которые ещё не дошли до моего MR, ревью или тестирования. */
function canStartDev(i) {
  return i.assignedToMe && i.statusCategory !== 'done' && !hasMyMr(i) && !i.level && !/ready|testing|released/i.test(i.status || '');
}

async function resolveConflict(m, i, go) {
  try {
    const r = await api.devConflict(mrForRunner(m, i.key, i.summary));
    go('dev', { id: r.id });
  } catch (e) { alert(e.message); }
}

/** Поля экрана перехода Jira: те же, что Jira спрашивает в своём окне перехода. */
function TransitionForm({ pick, setPick, busy, onSubmit }) {
  const { t, values } = pick;
  const val = (f) => values[f.key] ?? f.value;
  const set = (k, v) => setPick({ t, values: { ...values, [k]: v } });
  return (
    <div className="section" style={{ gridColumn: '1 / -1' }}>
      <div className="muted" style={{ marginBottom: 6 }}>{t.name}{t.to && t.to !== t.name ? ` → ${t.to}` : ''}: поля перехода</div>
      {t.fields.map((f) => (
        <div key={f.key} style={{ marginBottom: 6 }}>
          <span>{f.name}{f.required ? ' *' : ''}</span>{' '}
          {f.kind === 'select' && (
            <select value={val(f)} disabled={busy} onChange={(e) => set(f.key, e.target.value)}>
              <option value="">—</option>
              {f.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          )}
          {f.kind === 'multi' && (
            <span style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 10px', marginTop: 2 }}>
              {f.options.map((o) => {
                const cur = val(f) || [];
                const on = cur.includes(o.id);
                return (
                  <label key={o.id} style={{ whiteSpace: 'nowrap' }}>
                    <input type="checkbox" checked={on} disabled={busy}
                      onChange={() => set(f.key, on ? cur.filter((x) => x !== o.id) : [...cur, o.id])} /> {o.label}
                  </label>
                );
              })}
            </span>
          )}
          {(f.kind === 'text' || f.kind === 'number') && (
            <input value={val(f)} disabled={busy} inputMode={f.kind === 'number' ? 'decimal' : undefined}
              onChange={(e) => set(f.key, e.target.value)} />
          )}
        </div>
      ))}
      <span style={{ display: 'inline-flex', gap: 6 }}>
        <button className="small" disabled={busy} onClick={onSubmit}>Перевести</button>
        <button className="small" disabled={busy} onClick={() => setPick(null)}>Отмена</button>
      </span>
    </div>
  );
}

/** Переключалка ревьюеров L1/L2: люди с доски + поиск по Jira; пишет в поля ревьюеров задачи. */
function ReviewersEditor({ i, people, onDone }) {
  const [l1, setL1] = useState(i.reviewers.l1Id || '');
  const [l2, setL2] = useState(i.reviewers.l2Id || '');
  const [q, setQ] = useState('');
  const [found, setFound] = useState([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (q.trim().length < 2) { setFound([]); return; }
    const t = setTimeout(() => api.searchUsers(q).then(setFound).catch(() => setFound([])), 300);
    return () => clearTimeout(t);
  }, [q]);
  // текущие ревьюеры и найденные — в списке, даже если их нет на доске
  const list = useMemo(() => {
    const m = new Map(people.map((p) => [p.id, p]));
    if (i.reviewers.l1Id) m.set(i.reviewers.l1Id, { id: i.reviewers.l1Id, name: i.reviewers.l1 });
    if (i.reviewers.l2Id) m.set(i.reviewers.l2Id, { id: i.reviewers.l2Id, name: i.reviewers.l2 });
    found.forEach((p) => m.set(p.id, p));
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [people, found, i.reviewers]);
  async function save() {
    const picks = {};
    if (l1 !== (i.reviewers.l1Id || '')) picks.l1 = l1;
    if (l2 !== (i.reviewers.l2Id || '')) picks.l2 = l2;
    if (!Object.keys(picks).length) { onDone(); return; }
    setBusy(true);
    try { await api.setReviewers(i.key, picks); onDone(); } catch (e) { alert(e.message); } finally { setBusy(false); }
  }
  const sel = (v, set) => (
    <select value={v} disabled={busy} onChange={(e) => set(e.target.value)}>
      <option value="">— нет —</option>
      {list.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
  );
  return (
    <div className="section" style={{ gridColumn: '1 / -1' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginBottom: 6 }}>
        <span>L1</span>{sel(l1, setL1)}<span>L2</span>{sel(l2, setL2)}
      </div>
      <div style={{ marginBottom: 6 }}>
        <input value={q} disabled={busy} placeholder="Найти в Jira: имя или почта" onChange={(e) => setQ(e.target.value)} />
        {q.trim().length >= 2 && <span className="muted"> {found.length ? `найдено: ${found.length}, выберите в списке` : 'никого'}</span>}
      </div>
      <span style={{ display: 'inline-flex', gap: 6 }}>
        <button className="small" disabled={busy} onClick={save}>Сохранить</button>
        <button className="small" disabled={busy} onClick={onDone}>Отмена</button>
      </span>
    </div>
  );
}

function IssuePanel({ i, people = [], runs, onClose, onStart, go }) {
  const [editRv, setEditRv] = useState(false);
  const [trans, setTrans] = useState(null);
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState(null); // переход с экраном полей: { t, values }
  useEffect(() => { setTrans(null); setPick(null); setEditRv(false); }, [i.key]);

  async function loadTransitions() {
    try { setTrans(await api.transitions(i.key)); } catch (e) { alert(e.message); }
  }
  function chooseTransition(id) {
    const t = trans.find((x) => x.id === id);
    if (!t) return;
    if (t.fields?.length) setPick({ t, values: {} });
    else doTransition(t);
  }
  async function doTransition(t, values = {}) {
    setBusy(true);
    try { await api.transition(i.key, t.id, t.fields || [], values); setTrans(null); setPick(null); }
    catch (e) { alert(e.message); } finally { setBusy(false); }
  }

  return (
    <div className="drawer">
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <button className="link key" onClick={() => open(i.url)}>{i.key} ↗</button>
        <button className="small" onClick={onClose}>✕</button>
      </div>
      <h3>{i.summary}</h3>
      <div className="grid2 small">
        <span className="muted">Статус</span>
        <span>
          {i.status}{' '}
          {!trans && <button className="link small" onClick={loadTransitions}>сменить</button>}
          {trans && !pick && (
            <select disabled={busy} defaultValue="" onChange={(e) => e.target.value && chooseTransition(e.target.value)}>
              <option value="">— перевести в —</option>
              {trans.map((t) => <option key={t.id} value={t.id}>{t.name}{t.to && t.to !== t.name ? ` → ${t.to}` : ''}</option>)}
            </select>
          )}
        </span>
        {pick && <TransitionForm pick={pick} setPick={setPick} busy={busy} onSubmit={() => doTransition(pick.t, pick.values)} />}
        <span className="muted">Исполнитель</span><span>{i.assignee || '—'}</span>
        <span className="muted">Ревьюеры</span>
        <span>L1: {i.reviewers.l1 || '—'}{i.reviewers.meL1 ? ' (я)' : ''} · L2: {i.reviewers.l2 || '—'}{i.reviewers.meL2 ? ' (я)' : ''}
          {!editRv && <>{' '}<button className="link small" onClick={() => setEditRv(true)}>сменить</button></>}
        </span>
        {editRv && <ReviewersEditor i={i} people={people} onDone={() => setEditRv(false)} />}
      </div>
      {(i.hints.length > 0 || reviewFindings(i).total > 0) && (
        <div>
          {i.assignedToMe && <FindingsChip i={i} />}
          {i.hints.map((h) => <Chip key={h.code} tone="warn">{h.text}</Chip>)}
        </div>
      )}

      <SummaryBlock issueKey={i.key} />

      <TimeBlock i={i} />

      <div className="section">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <h5 style={{ margin: 0, whiteSpace: 'nowrap' }}>Merge requests</h5>
          <span style={{ display: 'inline-flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6, alignItems: 'center' }}>
            <FixReviewButton i={i} runs={runs} go={go} />
            {canAskReview(i) && <SlackReviewButton key={i.key} i={i} go={go} />}
            {i.assignedToMe && <SelfReviewButton i={i} run={taskRunOf(runs)} go={go} />}
            {i.mrs.length > 1 && <OpenAllMrsButton mrs={i.mrs} />}
          </span>
        </div>
        {!i.mrs.length && <div className="muted small">Нет MR в текущем спринте</div>}
        {i.mrs.map((m) => <MrBox key={m.id} m={m} i={i} go={go} />)}
      </div>

      <div className="section">
        <h5>Claude</h5>
        {runs.map((r) => (
          <div key={r.id} className="small" style={{ marginBottom: 4 }}>
            <Chip tone={RUN_STATUS[r.status]?.[0]}>{RUN_STATUS[r.status]?.[1]}</Chip>
            {r.task ? `чат задачи · ${runJobLabel(r)}${r.lines?.length ? ` · линии ${r.lines.join(', ')}` : ''}${r.repos?.length ? ` · ${[...new Set(r.repos.map((x) => x.name))].join(', ')}` : ''}${r.planAsk?.state === 'published' ? ' · план опубликован в Jira' : r.planAsk?.state === 'ask' ? ' · план ждёт решения о публикации' : ''}` : runJobLabel(r)} · <button className="link" onClick={() => go('dev', { id: r.id })}>открыть</button>
          </div>
        ))}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {canStartDev(i) && <StartButton runs={runs} onStart={onStart} />}
          <PlanButton i={i} run={taskRunOf(runs)} go={go} />
        </div>
        {!runs.length && <div className="muted small">Запусков по задаче нет</div>}
      </div>
    </div>
  );
}

const SUMMARY_TEXT = {
  ru: { title: 'Что нужно сделать', loading: 'Claude пересказывает задачу…', refresh: 'Пересказать заново', copyAll: 'Копировать всё', original: 'Оригинал описания', empty: 'В задаче нет описания' },
  en: { title: 'What needs to be done', loading: 'Claude is summarizing the task…', refresh: 'Summarize again', copyAll: 'Copy all', original: 'Original description', empty: 'The task has no description' },
};

function SummaryBlock({ issueKey }) {
  const [lang, setLang] = useState(() => localStorage.getItem('summaryLang') || 'ru');
  const [state, setState] = useState({ loading: true });
  const [showOrig, setShowOrig] = useState(false);
  const t = SUMMARY_TEXT[lang];

  async function load(force = false) {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const r = await api.summary(issueKey, lang, force);
      setState({ ...r, forKey: `${issueKey}:${lang}` });
    } catch (e) {
      setState({ error: e.message });
    }
  }
  useEffect(() => { setShowOrig(false); load(false); }, [issueKey, lang]);

  function switchLang(l) {
    localStorage.setItem('summaryLang', l);
    setLang(l);
  }

  const fresh = state.forKey === `${issueKey}:${lang}`;
  const md = jiraMonoToMd(state.summary || ''); // старые пересказы в кэше могли скопировать {{x}} из описания
  return (
    <div className="section">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <h5 style={{ margin: 0 }}>{t.title}</h5>
        <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {fresh && state.summary && <CopyBtn text={mdPlainAll(md)} label={t.copyAll} />}
          {fresh && !state.loading && <button className="link xs" onClick={() => load(true)}>{t.refresh}</button>}
          <span className="seg">
            {['ru', 'en'].map((l) => <button key={l} className={`small ${lang === l ? 'on' : ''}`} onClick={() => switchLang(l)}>{l.toUpperCase()}</button>)}
          </span>
        </span>
      </div>
      {state.loading && !fresh && <div className="muted small">{t.loading}</div>}
      {state.error && <div className="bad small">{state.error}</div>}
      {fresh && <div className={`summary ${state.loading ? 'stale' : ''}`}>{renderMd(md, { copy: true })}</div>}
      {fresh && state.loading && <div className="muted xs">{t.loading}</div>}
      {fresh && (
        state.description
          ? <>
              <button className="link xs" style={{ marginTop: 6 }} onClick={() => setShowOrig(!showOrig)}>{showOrig ? '▾' : '▸'} {t.original}</button>
              {showOrig && <div className="original">{state.description}</div>}
            </>
          : <div className="faint xs" style={{ marginTop: 6 }}>{t.empty}</div>
      )}
    </div>
  );
}


function TimeBlock({ i }) {
  const t = i.time;
  const [val, setVal] = useState('');
  const [comment, setComment] = useState('');
  const [msg, setMsg] = useState('');
  const [kind, setKind] = useState(''); // вид работы Tempo; пусто — Tempo без других видов, ворклог в Jira
  const [busy, setBusy] = useState(false);
  useEffect(() => { setVal(''); setComment(''); setMsg(''); }, [i.key]);
  async function log() {
    setBusy(true);
    try { setMsg(await api.worklog(i.key, val, comment, kind || undefined, kind ? kindLabel(kind) : undefined)); setVal(''); setComment(''); }
    catch (e) { setMsg(e.message); } finally { setBusy(false); }
  }
  return (
    <div className="section">
      <h5>Время</h5>
      <div className="small" style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span>{t.est ? `оценка ${fmtDur(t.est)}` : 'без оценки'}</span>
        <span className={t.over ? 'bad' : ''}>потрачено {fmtDur(t.spent)}{t.over ? ` · +${fmtDur(t.spent - t.est)}` : ''}</span>
      </div>
      <Bar percent={t.percent} over={t.over} />
      {t.claudeSeconds > 0 && <div className="muted xs">из них агент Claude работал {fmtDur(t.claudeSeconds)}</div>}
      <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
        <input style={{ width: 90 }} placeholder="1h 30m" value={val} onChange={(e) => setVal(e.target.value)} />
        <MyKindSelect value={kind} onChange={setKind} />
        <input style={{ flex: 1, minWidth: 0 }} placeholder="Что сделано (моё время)" value={comment} onChange={(e) => setComment(e.target.value)} />
        <button className="small" onClick={log} disabled={!val || busy}>{busy ? 'Логирую…' : 'Залогировать'}</button>
      </div>
      {msg && <div className="xs muted" style={{ marginTop: 4 }}>{msg}</div>}
      <ClaudeTimeBox issueKey={i.key} agentSeconds={t.claudeSeconds} />
    </div>
  );
}

export function MrBox({ m, i, go, showBots = true, showHumans = true }) {
  const [tone, text] = mrStatus(m);
  const a = m.author;
  const self = a?.selfFindings || [];
  const threads = a ? [...(showHumans ? [...self, ...a.todo, ...a.general] : []), ...(showBots ? a.botOpen : [])] : [];
  const [picked, setPicked] = useState(() => new Set());
  // по умолчанию отмечены находки агентов (саморевью и Duo); замечания людей — только вручную
  useEffect(() => { setPicked(new Set([...self, ...(a?.botOpen || [])].map((t) => t.id))); }, [m.id, m.updatedAt]);
  const conflict = m.blockers.some((b) => b.code === 'conflict');

  async function giveToClaude(withConflict = false) {
    // замечания Duo помечаем: на них агент отвечает и резолвит тред
    const list = threads.filter((t) => picked.has(t.id)).map((t) => (a.botOpen.includes(t) ? { ...t, bot: true } : t));
    if (!list.length) return alert('Отметьте замечания для Claude');
    try { const r = await api.devThreads(mrForRunner(m, i.key, i.summary), list, withConflict); go('dev', { id: r.id }); } catch (e) { alert(e.message); }
  }

  return (
    <div className="mrbox">
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
        <button className="link" onClick={() => open(m.url)}>{m.ref} ↗</button>
        <span className={`small ${tone === 'neu' ? 'muted' : tone}`}>{text}</span>
      </div>
      <div className="xs muted">{m.source_branch} → {m.target_branch}{m.mine ? '' : ` · ${m.authorName}`}{m.approvedBy?.length ? ` · approved: ${m.approvedBy.join(', ')}` : ''}</div>
      {m.dependsOn && <Chip tone="warn">цепочка: нацелен на ветку {m.dependsOn.join(', ')}</Chip>}
      {m.mine && m.state === 'opened' && m.mrReview && (
        m.mrReview.current
          ? <Chip tone="ok" title="mr-review Summary новее последнего коммита — merge-gate пройдёт">mr-review ✓</Chip>
          : <Chip tone="warn" title={m.mrReview.lastSummaryAt ? 'После последнего mr-review были новые коммиты' : 'mr-review по MR ещё не запускали'}>нет mr-review на текущей ревизии</Chip>
      )}
      {m.blockers.map((b) => <Chip key={b.code} tone="bad">{b.text}</Chip>)}
      {a?.waiting.length > 0 && <Chip tone="warn">{a.waiting.length} отвечено, ждут ревьюера</Chip>}
      {threads.map((t) => (
        <div className="thread" key={t.id}>
          <input type="checkbox" checked={picked.has(t.id)} onChange={(e) => {
            const s = new Set(picked);
            e.target.checked ? s.add(t.id) : s.delete(t.id);
            setPicked(s);
          }} />
          <div style={{ flex: 1 }}>
            {self.includes(t)
              ? <Chip tone={['critical', 'major'].includes(t.severity) ? 'bad' : 'warn'}>mr-review · {t.severity}</Chip>
              : <Chip tone={a.botOpen.includes(t) ? 'vio' : 'bad'}>{a.botOpen.includes(t) ? 'Duo' : t.authorName}{t.severity ? ` · ${t.severity}` : ''}</Chip>}
            {t.file && <span className="faint xs filepath">{t.file}{t.line ? `:${t.line}` : ''}</span>}
            <div className="body">{t.body.slice(0, 500)}</div>
            {t.lastBody && <div className="xs muted">↳ {t.lastAuthorName}: {t.lastBody.slice(0, 200)}</div>}
          </div>
        </div>
      ))}
      {m.review && (m.review.replied.length > 0 || m.review.waiting.length > 0) && (
        <div className="xs muted" style={{ marginTop: 4 }}>
          мои треды: автор ответил {m.review.replied.length}, ждут автора {m.review.waiting.length}
        </div>
      )}
      {m.state === 'opened' && (m.mine) && (
        <div className="cardacts">
          {conflict && threads.length > 0
            ? <button className="small" onClick={() => giveToClaude(true)} title="Claude сначала разрешит конфликт merge целевой ветки, потом исправит отмеченные замечания">Исправить замечания ({picked.size}) и конфликт</button>
            : <>
              {conflict && <button className="small" onClick={() => resolveConflict(m, i, go)}>Разрешить конфликт</button>}
              {threads.length > 0 && <button className="small" onClick={() => giveToClaude()}>Отдать Claude ({picked.size})</button>}
            </>}
        </div>
      )}
    </div>
  );
}

function StartDialog({ issue, settings, planRun, onClose, go }) {
  const project = useMemo(() => (settings?.projects || []).find((p) => p.jiraProject === issue.key.split('-')[0]), [settings, issue.key]);
  // план задачи: из сессии плана или из комментария ThreadWork в Jira; без него «Запустить» недоступна
  const [plan, setPlan] = useState(null);
  useEffect(() => {
    let alive = true;
    api.devFindPlan(issue.key).then((p) => alive && setPlan(p), (e) => alive && setPlan({ ok: false, message: e.message }));
    return () => { alive = false; };
  }, [issue.key, planRun?.status, planRun?.planAsk?.state]);
  // линию (hq/dev) предлагает приложение: по плану, прошлому MR или тексту задачи; человек может выбрать другую
  const [hint, setHint] = useState(null); // { line, reason, branches, reopen, warning }
  const [picked, setLines] = useState(null); // выбор человека; null — действует предложение
  const lines = picked || (hint?.line ? [hint.line] : []);
  useEffect(() => {
    let alive = true;
    api.devSuggestLine(issue.key).then((h) => alive && setHint(h),
      (e) => alive && setHint({ line: '', reason: `не удалось предложить линию (${e.message}) — выбери hq или dev` }));
    return () => { alive = false; };
  }, [issue.key]);
  const [repos, setRepos] = useState(() => new Set((project?.repos || []).filter((r) => r.defaultOn).map((r) => r.name)));
  const [err, setErr] = useState('');

  if (!project) {
    return (
      <Modal onClose={onClose}>
        <h3>{issue.key}</h3>
        <p>Проект {issue.key.split('-')[0]} не описан в настройках: добавьте его репозитории в Настройки → Проекты.</p>
        <button onClick={() => { onClose(); go('settings'); }}>К настройкам</button>
      </Modal>
    );
  }
  const missing = project.repos.filter((r) => repos.has(r.name) && !r.path);
  const toggleLine = (l) => setLines(lines.includes(l) ? lines.filter((x) => x !== l) : [...lines, l]);

  async function start() {
    setErr('');
    try {
      const res = await api.devStartTask(issue.key, lines, [...repos], issue.summary);
      onClose();
      go('dev', { id: res[0]?.id });
    } catch (e) { setErr(e.message); }
  }

  return (
    <Modal onClose={onClose}>
      <h3><span className="key">{issue.key}</span> {issue.summary}</h3>
      <div className="grid2">
        <span className="muted">Целевая ветка</span>
        <span>{project.lines.map((l) => <Chip key={l} tone={lines.includes(l) ? 'acc' : 'neu'} onClick={() => toggleLine(l)}>{l}</Chip>)}
          <div className="xs muted" style={{ marginTop: 4 }}>{!hint ? 'подбираю линию…' : hint.line ? <>Предлагаю <b>{hint.line}</b>: {hint.reason}</> : hint.reason}</div>
        </span>
        <span className="muted">Репозитории</span>
        <span>
          {project.repos.map((r) => (
            <label key={r.name} style={{ marginRight: 12, whiteSpace: 'nowrap' }}>
              <input type="checkbox" checked={repos.has(r.name)} onChange={(e) => {
                const s = new Set(repos);
                e.target.checked ? s.add(r.name) : s.delete(r.name);
                setRepos(s);
              }} /> {r.name}
            </label>
          ))}
        </span>
        <span className="muted">Ветки</span>
        <span className="small">
          {!lines.length && '—'}
          {lines.flatMap((l) => (hint?.branches?.[l] || []).filter((b) => repos.has(b.repo)).map((b) => (
            <div key={`${l}/${b.repo}`}>{b.repo}: <b>{b.branch}</b> от origin/{b.base}{b.merged && <span className="muted"> · новая, {b.merged.branch} уже смержена ({b.merged.ref})</span>}</div>
          )))}
          {hint?.warning && <div className="bad">{hint.warning}</div>}
        </span>
        {hint?.reopen?.comments?.length > 0 && <>
          <span className="muted">Переоткрыта</span>
          <span className="small">
            <details>
              <summary>{hint.reopen.by}, {new Date(hint.reopen.at).toLocaleDateString('ru-RU')} — причина</summary>
              {hint.reopen.comments.map((c, n) => <pre key={n} style={{ whiteSpace: 'pre-wrap', maxHeight: 240, overflow: 'auto' }}>{c.text}</pre>)}
            </details>
          </span>
        </>}
        <span className="muted">После</span>
        <span className="small muted">тесты зелёные → коммит → push и MR только по твоей кнопке</span>
        <span className="muted">Оценка</span><span className="small">{issue.time.est ? fmtDur(issue.time.est) : 'нет'}</span>
        <span className="muted">План</span>
        <span className="small">
          {!plan ? <span className="muted">ищу план…</span>
            : plan.ok ? (
              <details>
                <summary>{plan.source === 'jira' ? 'комментарий ThreadWork в Jira' : `из сессии плана${plan.published ? ' · опубликован в Jira' : ''}`} — Claude не будет составлять план заново</summary>
                <pre style={{ whiteSpace: 'pre-wrap', maxHeight: 240, overflow: 'auto' }}>{plan.text}</pre>
              </details>
            ) : <span className="bad">{plan.message}</span>}
        </span>
      </div>
      {missing.length > 0 && <div className="err" style={{ margin: '10px 0 0' }}>Не указан путь к локальному клону: {missing.map((r) => r.name).join(', ')}</div>}
      {err && <div className="err" style={{ margin: '10px 0 0' }}>{err}</div>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <button onClick={onClose}>Отмена</button>
        {plan && !plan.ok && (planRun && plan.reason !== 'none'
          ? <button onClick={() => { onClose(); go('dev', { id: planRun.id }); }}>Открыть чат задачи</button>
          : <PlanButton i={issue} run={planRun} go={(...a) => { onClose(); go(...a); }} />)}
        <button className="primary" disabled={!plan?.ok || !lines.length || !repos.size || missing.length > 0} onClick={start}>Запустить Claude</button>
      </div>
    </Modal>
  );
}

import React, { useEffect, useRef, useState } from 'react';
import { api, open, Chip, Modal, fmtDur, ago, RUN_STATUS, renderMd, ApprovalAsks, pendingAsks, FindingsAsks, pendingFindings, PlanAsk, pendingPlan, PermissionAsks, pendingPermissions } from './ui.jsx';
import { ClaudeTimeBox } from './Time.jsx';
import { LimitsBar, LoginHint } from './Usage.jsx';
import { runSearchText, matchesQuery } from './search.mjs';
import { isUnread } from './unread.mjs';
import { slashQuery, filterSkills } from './skillpick.mjs';
import { runMrs, taskUrl, pushWaits, submoduleUpdateCmd } from './mrlinks.mjs';
import { cancelledMessage } from './chatcancel.mjs';
import { isOthers, pickRun } from './devpick.mjs';
import { runJobLabel, otherStages } from './runlabel.mjs';
import { timeChat, clock, durText, stopwatch } from './chattime.mjs';
import { buildChat, groupSummary, toolCategory, toolLabel, liveStatus, TOOL_ICON } from './chatview.mjs';

/** Шапка ревью: мой раунд по каждому MR и публикуются ли новые замечания сразу или идут мне на решение. */
/** claude-opus-5[1m] → Opus 5 · 1M */
function modelLabel(m) {
  const one = /\[1m\]/i.test(m);
  const base = String(m).replace(/\[[^\]]*\]$/, '').replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/-(\d+)$/, ' $1');
  return base.charAt(0).toUpperCase() + base.slice(1) + (one ? ' · 1M' : '');
}

function reviewModeText(modes) {
  if (!modes?.length) return 'раунд определится при запуске';
  const one = (m) => `раунд ${m.round}${m.self ? ' (свой MR)' : ''} · ${m.askMode ? 'новые замечания — на твоё решение' : 'замечания публикуются сразу'}`;
  return modes.length === 1 ? one(modes[0]) : modes.map((m) => `${m.ref}: ${one(m)}`).join('; ');
}

/** Результат инструмента: длинный — свёрнут до нескольких строк, «Показать ещё» раскрывает. */
function Output({ text, error }) {
  const [more, setMore] = useState(false);
  const long = text.length > 500 || text.split('\n').length > 8;
  return (
    <div className={`tout ${error ? 'err' : ''} ${long && !more ? 'clamped' : ''}`}>
      <pre>{text}</pre>
      {long && <button className="link tmore" onClick={() => setMore((v) => !v)}>{more ? 'Свернуть' : 'Показать ещё'}</button>}
    </div>
  );
}

/** Строка инструмента: значок, подпись, сервер MCP; раскрывается — команда, diff правки, результат, действия агента. */
function ToolRow({ it }) {
  const { e, res, children } = it;
  const cat = toolCategory(e);
  const err = res?.kind === 'error' || e.kind === 'error';
  const showDetail = e.detail && e.detail !== toolLabel(e) && cat !== 'mcp';
  const body = showDetail || e.diff || res?.text || children?.length || (cat === 'mcp' && e.detail);
  const head = (
    <>
      <span className={`ticon ${cat}`}>{TOOL_ICON[cat]}</span>
      <span className="tlabel">{toolLabel(e)}</span>
      {e.server && <span className="tserver">• {e.server}</span>}
      {children?.length > 0 && <span className="tserver">• {children.length} {children.length === 1 ? 'действие' : children.length < 5 ? 'действия' : 'действий'}</span>}
      {err && <span className="bad tserver">• ошибка</span>}
      {!res && e.id && <span className="tserver faint">…</span>}
    </>
  );
  if (!body) return <div className="trow plain">{head}</div>;
  return (
    <details className={`trow ${err ? 'has-err' : ''}`}>
      <summary>{head}</summary>
      <div className="tbody">
        {(showDetail || (cat === 'mcp' && e.detail)) && <pre className="tdetail">{cat === 'cmd' ? `$ ${e.detail}` : e.detail}</pre>}
        {e.diff && (
          <div className="tdiff">
            {e.diff.split('\n').map((l, i) => <div key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : ''}>{l || ' '}</div>)}
          </div>
        )}
        {children?.length > 0 && (
          <div className="tchildren">
            {children.map((c, i) => <div key={i} className="tchild"><span className={`ticon ${toolCategory(c)}`}>{TOOL_ICON[toolCategory(c)]}</span>{toolLabel(c)}</div>)}
          </div>
        )}
        {res?.text && <Output text={res.text} error={res.kind === 'error'} />}
      </div>
    </details>
  );
}

/** Группа действий подряд — свёрнута в строку-сводку, как в чате Claude. */
function Activity({ a }) {
  return (
    <details className={`act ${a.errors ? 'has-err' : ''}`}>
      <summary>
        <span className="act-sum">{groupSummary(a.items)}</span>
        {a.errors ? <span className="bad"> · {a.errors} с ошибкой</span> : null}
        {a.ms != null && <span className="faint" title="сколько шёл этот блок действий"> · {durText(a.ms)}</span>}
        <span className="chev">›</span>
      </summary>
      <div className="act-body">
        {a.items.map((it, i) => (it.kind === 'tool'
          ? <ToolRow key={i} it={it} />
          : <div key={i} className={`act-line ${it.e.kind}`}>{it.e.text}</div>))}
      </div>
    </details>
  );
}

/** Карточка плана (последний TodoWrite): выполнено, в работе, впереди. */
function PlanCard({ todos }) {
  const done = todos.filter((t) => t.status === 'completed').length;
  return (
    <div className="plancard">
      <div className="plancard-hd">План <span className="faint">· {done} из {todos.length}</span></div>
      {todos.map((t, i) => (
        <div key={i} className={`todo ${t.status}`}>
          <span className="todo-mark" />
          <span>{t.status === 'in_progress' && t.active ? t.active : t.content}</span>
        </div>
      ))}
    </div>
  );
}

/** Окно «Подключить сессию Claude Code»: сессии из папок рабочих проектов, ключ задачи, подключение. */
function AttachSession({ onClose, onDone }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [keys, setKeys] = useState({});
  const [busy, setBusy] = useState('');
  useEffect(() => {
    api.ccSessions().then((d) => { setData(d); setKeys(Object.fromEntries(d.sessions.map((x) => [x.sessionId, x.key || '']))); })
      .catch((e) => setErr(e.message));
  }, []);
  async function attach(x) {
    setErr('');
    if (x.maybeOpen && !window.confirm('В эту сессию писали меньше 2 минут назад: возможно, она ещё открыта. Подключай, только если закрыла её там. Подключить?')) return;
    setBusy(x.sessionId);
    try { const run = await api.ccAttach(x.sessionId, String(keys[x.sessionId] || '').trim().toUpperCase(), x.title); onDone(run); }
    catch (e) { setErr(e.message); } finally { setBusy(''); }
  }
  return (
    <Modal wide onClose={onClose}>
      <h3 style={{ marginTop: 0 }}>Подключить сессию Claude Code</h3>
      <div className="xs muted" style={{ marginBottom: 8 }}>
        Сессии с этого компьютера (терминал, приложение Claude, IDE) из папок рабочих проектов{data?.roots?.length ? `: ${data.roots.join(', ')}` : ''}.
        После подключения пиши в неё здесь, а в старом окне не продолжай — одну сессию нельзя вести в двух местах.
      </div>
      {err && <div className="err" style={{ margin: '0 0 8px' }}>{err}</div>}
      {!data && !err && <div className="muted">Ищу сессии…</div>}
      {data && !data.roots.length && <div className="muted">В Настройки → Проекты не указаны пути репозиториев.</div>}
      {data && data.roots.length > 0 && !data.sessions.length && <div className="muted">Сессий в папках рабочих проектов не нашлось.</div>}
      <div className="cclist">
        {data?.sessions.map((x) => (
          <div key={x.sessionId} className="ccrow">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div><b>{x.title || x.firstPrompt.slice(0, 90) || x.sessionId}</b>{x.maybeOpen && <Chip tone="warn">возможно, открыта</Chip>}{!x.cwdExists && <Chip tone="neu">папки нет</Chip>}</div>
              <div className="xs muted">{ago(x.updatedAt)} · {x.userTurns} сообщ. · {x.gitBranch ? `ветка ${x.gitBranch} · ` : ''}{x.cwd}</div>
              {x.title && x.firstPrompt && <div className="xs faint ccprompt">{x.firstPrompt}</div>}
            </div>
            <input className="cckey" placeholder="NHQ-1234" value={keys[x.sessionId] || ''} onChange={(e) => setKeys((k) => ({ ...k, [x.sessionId]: e.target.value }))} />
            <button className="primary" disabled={!!busy || !/^[A-Za-z][A-Za-z0-9]+-\d+$/.test(String(keys[x.sessionId] || '').trim())} onClick={() => attach(x)}>{busy === x.sessionId ? 'Подключаю…' : 'Подключить'}</button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

const needsMe = (r) => r.needsAnswer || pendingPermissions(r).length > 0 || pendingFindings(r).length > 0 || pendingAsks(r).length > 0 || pendingPlan(r);
const lineLabel = runJobLabel;

/** Шапка чата задачи: где идёт сессия, линии, план и очередь заданий. */
function taskHeader(run) {
  const parts = [`чат задачи · сейчас: ${runJobLabel(run)}`];
  parts.push(run.imported ? `сессия Claude Code из ${run.cwd}${run.imported.branch ? ` · ветка ${run.imported.branch}` : ''}` : (run.cwd || run.dir || ''));
  if (run.lines?.length) parts.push(`линии: ${run.lines.join(', ')}`);
  if (run.planAsk) parts.push(`план${run.planLine ? ` от ${run.planLine}` : ''}: ${run.planAsk.state === 'published' ? 'опубликован в Jira' : run.planAsk.state === 'ask' ? 'ждёт решения о публикации' : 'черновик'}`);
  if (run.queue?.length) parts.push(`в очереди: ${run.queue.map((q) => q.note.split('\n')[0]).join('; ')}`);
  return parts.filter(Boolean).join(' · ');
}

/** «Открыть MR» в шапке запуска: один MR — он, несколько — все сразу, в браузере. */
function OpenMrButton({ mrs }) {
  if (!mrs.length) return null;
  return (
    <button title={mrs.map((m) => m.ref).join(', ')} onClick={() => mrs.forEach((m) => open(m.url))}>
      {mrs.length > 1 ? `Открыть MR (${mrs.length})` : 'Открыть MR'}
    </button>
  );
}

export default function Dev({ runs, focus, seen, markSeen, issues = [], jiraBase = '' }) {
  // без перехода к конкретному чату — «Мои» и тот, где Claude сейчас работает (devpick.mjs)
  const [sel, setSel] = useState(() => focus?.id || pickRun(runs, 'mine')?.id);
  const [scope, setScope] = useState(() => { const f = runs.find((r) => r.id === focus?.id); return f && isOthers(f) ? 'others' : 'mine'; });
  useEffect(() => {
    if (!focus?.id) return;
    setSel(focus.id);
    const f = runs.find((r) => r.id === focus.id);
    if (f) setScope(isOthers(f) ? 'others' : 'mine');
  }, [focus]);
  const [q, setQ] = useState('');
  const inScope = runs.filter((r) => (scope === 'others') === isOthers(r));
  const shown = inScope.filter((r) => matchesQuery(runSearchText(r), q));
  const run = runs.find((r) => r.id === sel && (scope === 'others') === isOthers(r));
  // выбранный чат не из этого раздела (сменили «Мои»/«Не мои», запуски ещё грузились) — открыть подходящий
  // (кроме чата из перехода, которого в списке ещё нет: только что запущен)
  useEffect(() => {
    if (run || (sel && sel === focus?.id && !runs.some((r) => r.id === sel))) return;
    const p = pickRun(runs, scope); if (p) setSel(p.id);
  }, [scope, run?.id, runs.length]);
  const [attachOpen, setAttachOpen] = useState(false);
  const unread = (r) => !!seen && isUnread(r, seen);
  // открытый чат — прочитан, в том числе когда новый ответ приходит, пока он открыт
  useEffect(() => { if (run && unread(run)) markSeen(run.id); }, [run?.id, run?.finishedAt, run?.status]);
  const working = (others) => runs.filter((r) => isOthers(r) === others && ['running', 'preparing', 'queued'].includes(r.status)).length;
  const Busy = ({ others }) => { const n = working(others); return n ? <span className="tabbusy" title={`Claude работает: ${n}`}><span className="dot" />{n}</span> : null; };
  const count = (others) => { const l = runs.filter((r) => isOthers(r) === others); const n = l.filter(needsMe).length; const u = l.filter(unread).length; return `${l.length}${n ? ` · ❓${n}` : ''}${u ? ` · ●${u}` : ''}`; };

  return (
    <>
      <div className="runs">
        <div className="runs-tools">
          <span className="seg">
            <button className={scope === 'mine' ? 'on' : ''} onClick={() => setScope('mine')}>Мои ({count(false)})<Busy others={false} /></button>
            <button className={scope === 'others' ? 'on' : ''} onClick={() => setScope('others')} title="Ревью MR коллег">Не мои ({count(true)})<Busy others /></button>
          </span>
          <button className="small" onClick={() => setAttachOpen(true)} title="Подключённая сессия появится во вкладке «Мои»">Подключить сессию Claude Code</button>
          <input type="search" className="runs-search" placeholder="Поиск: ключ, название, ветка, ответ Claude" title="Несколько слов — ищутся все сразу. Esc — очистить"
            value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setQ(''); }} />
          {q && <span className="xs muted">{shown.length} из {inScope.length}</span>}
        </div>
        {attachOpen && <AttachSession onClose={() => setAttachOpen(false)} onDone={(r) => { setAttachOpen(false); setScope('mine'); setSel(r.id); }} />}
        {!shown.length && q && inScope.length > 0 && <div className="empty">Ничего не нашлось по «{q}».</div>}
        {!inScope.length && <div className="empty">{scope === 'others' ? 'Ревью чужих MR пока нет. Запускается из вкладки «Ревью».' : 'Запусков пока нет. Нажми «В разработку» на карточке задачи.'}</div>}
        {shown.map((r) => {
          const [tone, text] = RUN_STATUS[r.status] || ['neu', r.status];
          return (
            <div key={r.id} className={`run ${sel === r.id ? 'sel' : ''} ${unread(r) ? 'unread' : ''}`} onClick={() => setSel(r.id)}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>{unread(r) && <span className="newdot" title="Новый ответ Claude — чат ещё не открыт" />}<span className="key">{r.key}</span> <span className="faint xs">{lineLabel(r)}</span></span>
                {pendingPermissions(r).length ? <Chip tone="bad">{pendingPermissions(r).some((a) => a.questions?.length) ? '❓ вопрос' : '🔐 разрешение?'}</Chip>
                  : r.needsAnswer ? <Chip tone="bad">❓ ждёт ответа</Chip>
                  : pendingFindings(r).length ? <Chip tone="bad">❓ замечания: решить</Chip>
                  : pendingAsks(r).length ? <Chip tone="ok">✓ апрув?</Chip>
                  : pendingPlan(r) ? <Chip tone="ok">📝 план: в Jira?</Chip>
                  : r.planAsk?.state === 'published' && r.status === 'done' ? <Chip tone="ok">{['📝 план в Jira', ...otherStages(r, 'план')].join(' / ')}</Chip>
                  : pushWaits(r).some((w) => w.unpushed || w.uncommitted) ? <Chip tone="warn">⬆ ждёт пуша</Chip>
                  : <Chip tone={tone}>{text}</Chip>}
              </div>
              <div className="small">{r.summary}</div>
              <div className="xs muted">{r.lastText?.slice(0, 120)}</div>
            </div>
          );
        })}
      </div>
      {run ? <RunDetail key={run.id} run={run} issues={issues} jiraBase={jiraBase} /> : <div className="empty" style={{ flex: 1 }}>Выбери запуск слева</div>}
    </>
  );
}

/** Карточка в конце чата: в ветках есть то, чего нет в GitLab, — кнопка «Push и MR» прямо здесь. */
function PushWait({ run, onPush }) {
  const [busy, setBusy] = useState(false);
  const waits = pushWaits(run);
  if (!waits.length) return null;
  const canPush = waits.some((w) => w.unpushed > 0);
  const n = (k, one, few, many) => `${k} ${k % 10 === 1 && k % 100 !== 11 ? one : k % 10 >= 2 && k % 10 <= 4 && (k % 100 < 10 || k % 100 >= 20) ? few : many}`;
  return (
    <div className="msg claude">
      <div className="who">Ждёт пуша в GitLab</div>
      <div className="bubble ask perm">
        {waits.map((w) => (
          <div key={w.name} className="approve-row">
            <span><b>{w.name}</b> <span className="xs muted">{w.branch}</span></span>
            <span className="xs">
              {w.unpushed > 0 && n(w.unpushed, 'коммит не запушен', 'коммита не запушено', 'коммитов не запушено')}
              {w.unpushed > 0 && w.uncommitted > 0 && ' · '}
              {w.uncommitted > 0 && n(w.uncommitted, 'файл без коммита', 'файла без коммита', 'файлов без коммита')}
              {(w.unpushed > 0 || w.uncommitted > 0) && w.subDrift.length > 0 && ' · '}
              {w.subDrift.length > 0 && n(w.subDrift.length, 'сабмодуль не на пине', 'сабмодуля не на пине', 'сабмодулей не на пине')}
            </span>
          </div>
        ))}
        {waits.some((w) => w.uncommitted > 0) && <div className="xs muted" style={{ marginTop: 6 }}>Репозиторий с правками без коммита «Push и MR» пропустит — попроси Claude закоммитить.</div>}
        {waits.filter((w) => w.subDrift.length).map((w) => {
          const cmd = submoduleUpdateCmd(w.worktree, w.subDrift.map((d) => d.path));
          return (
            <div key={`drift-${w.name}`} className="xs muted" style={{ marginTop: 6 }}>
              <b>{w.name}</b>: папки сабмодулей стоят не на пинах из коммита — {w.subDrift.map((d) => `${d.path} (в коммите ${d.pinned}, в папке ${d.actual || '?'})`).join(', ')}.
              {' '}Это не правки: push не мешает, коммитить не нужно — коммит вернёт старый пин. Если пин в коммите верный, обнови папки:
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4 }}>
                <code style={{ flex: 1, overflowX: 'auto', whiteSpace: 'nowrap' }}>{cmd}</code>
                <button onClick={() => navigator.clipboard.writeText(cmd)}>Копировать</button>
              </div>
            </div>
          );
        })}
        {canPush && (
          <div style={{ marginTop: 8 }}>
            <button className="primary" disabled={busy} onClick={async () => { setBusy(true); try { await onPush(); } finally { setBusy(false); } }}>{busy ? 'Пушу…' : 'Push и MR'}</button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Последнее отправленное сообщение каждого запуска — чтобы «Стоп» вернул его в поле ввода, даже если чат переключали. */
const lastSent = new Map();

function RunDetail({ run, issues = [], jiraBase = '' }) {
  const jiraLink = taskUrl(run.key, jiraBase);
  const [log, setLog] = useState([]);
  const [msg, setMsg] = useState('');
  const [diff, setDiff] = useState(null);
  const [showTime, setShowTime] = useState(false);
  const [note, setNote] = useState('');
  const logRef = useRef(null);
  const active = ['running', 'preparing', 'queued'].includes(run.status);
  const isReview = run.line === 'review';
  const isPlan = run.line === 'plan';

  // Лог подгружаем при изменении записи (update приходит без лога)
  useEffect(() => { api.devLog(run.id).then(setLog); }, [run.id, run.logSize, run.updatedAt]);
  useEffect(() => { const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }, [log.length, run.needsAnswer, pendingPermissions(run).length, pendingAsks(run).length, pendingFindings(run).length, run.planAsk?.state, active, pushWaits(run).length]);
  const { chat, turnStart } = timeChat(buildChat(log), { open: active });
  const live = active ? liveStatus(log) : null;
  // живой счётчик идущего хода
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!active) return; setNow(Date.now()); const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, [active]);

  const act = (fn) => async () => {
    setNote('');
    try { const r = await fn(); if (Array.isArray(r)) setNote(r.join('\n')); } catch (e) { setNote(e.message); }
  };
  // вложения: 📎, вставка из буфера (скриншот) или перетаскивание в чат
  const [files, setFiles] = useState([]);
  const [drag, setDrag] = useState(false);
  const fileRef = useRef(null);
  const pickerRef = useRef(null);
  const addFiles = (list) => {
    const arr = [...(list || [])].filter((f) => f.size > 0 || f.type);
    if (!arr.length) return;
    setFiles((cur) => [...cur, ...arr.map((f, i) => {
      // у вставленного скриншота имени нет (или «image.png») — даём понятное
      const ext = (f.type.split('/')[1] || 'bin').replace('jpeg', 'jpg').replace(/\W.*$/, '');
      const name = f.name && f.name !== 'image.png' ? f.name : `screenshot-${Date.now()}${arr.length > 1 ? `-${i + 1}` : ''}.${ext}`;
      return { file: f, name };
    })]);
  };
  // итог уже есть, Claude ждёт только фоновую команду — писать можно, приложение её остановит
  const replied = active && !!run.replyAt;
  const canSend = (!active || replied) && run.sessionId && (msg.trim() || files.length);
  async function send() {
    if (!canSend) return;
    const sent = { text: msg.trim(), files, at: Date.now() };
    try {
      const payload = await Promise.all(files.map(async (x) => ({ name: x.name, data: new Uint8Array(await x.file.arrayBuffer()) })));
      await api.devContinue(run.id, sent.text, payload);
      lastSent.set(run.id, sent);
      setMsg(''); setFiles([]);
    } catch (e) { setNote(e.message); }
  }
  // «Стоп» вместо «Отправить», пока Claude работает: останавливает его и возвращает сообщение в поле — поправить и отправить снова
  const [stopping, setStopping] = useState(false);
  useEffect(() => { if (!active) setStopping(false); }, [active]);
  async function cancel() {
    setNote(''); setStopping(true);
    try {
      await api.devStop(run.id);
      const back = cancelledMessage(await api.devLog(run.id), lastSent.get(run.id));
      lastSent.delete(run.id);
      if (!back) return;
      // уже начатый новый текст не затираем
      setMsg((cur) => cur || back.text);
      setFiles((cur) => (cur.length ? cur : back.files));
    } catch (e) { setStopping(false); setNote(e.message); }
  }

  const [tone, text] = RUN_STATUS[run.status] || ['neu', run.status];
  return (
    <div className="rundetail">
      <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)', background: 'var(--surface)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {jiraLink
            ? <button className="link key" title="Открыть задачу в Jira" onClick={() => open(jiraLink)}>{run.key} ↗</button>
            : <span className="key">{run.key}</span>}
          <b>{run.summary}</b><Chip tone={tone}>{text}</Chip>
          <span className="spacer" />
          {run.context?.model && <span className="xs" title="модель и усилие (effort) сессии Claude">{modelLabel(run.context.model)}{run.context.effort ? ` · ${run.context.effort}` : ''}</span>}
          <span className="xs muted">агент {fmtDur((run.agentMs || 0) / 1000)} · ${(run.costUsd || 0).toFixed(2)} · {ago(run.updatedAt)}</span>
        </div>
        <div className="xs muted" style={{ margin: '4px 0' }}>{run.task ? taskHeader(run) : isReview ? `/mr-review из ${run.cwd || '…'} · ${reviewModeText(run.reviewModes)}` : isPlan ? `план задачи${run.planLine ? ` от линии ${run.planLine}` : ''}, только чтение${run.planRepos?.length ? ` · код: ${run.planRepos.map((x) => x.base ? `${x.name} (origin/${x.base})` : x.name).join(', ')}` : ''} · в Jira публикует ThreadWork` : run.imported ? `сессия Claude Code из ${run.cwd}${run.imported.branch ? ` · ветка ${run.imported.branch}` : ''}` : run.dir}</div>
        <div>
          {(run.repos || []).map((r) => (
            <Chip key={`${r.name}@${r.line || ''}`} tone={r.git?.unpushed ? 'warn' : 'neu'}>
              {r.line && run.lines?.length > 1 ? `${r.line} · ` : ''}{r.name}: {r.branch} → {r.base}
              {r.git ? ` · ${r.git.commits} комм.${r.git.unpushed ? `, ${r.git.unpushed} не запушено` : ''}${r.git.uncommitted ? `, ${r.git.uncommitted} изм. без коммита` : ''}${r.git.subDrift?.length ? `, ${r.git.subDrift.length} сабмод. не на пине` : ''}${r.git.untracked ? `, ${r.git.untracked} неотслеж.` : ''}` : ''}
            </Chip>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
          {active && <button onClick={act(() => api.devStop(run.id))}>Стоп</button>}
          <button onClick={act(() => api.devTerminal(run.id))}>Терминал</button>
          <OpenMrButton mrs={runMrs(run, issues)} />
          <button className={showTime ? 'primary' : ''} onClick={() => setShowTime((v) => !v)}>Время → Tempo</button>
          {!isReview && !isPlan && <button onClick={act(() => api.devEditor(run.id))}>VS Code</button>}
          {!isReview && !isPlan && !run.imported && <button onClick={act(async () => setDiff(await api.devDiff(run.id)))}>Diff</button>}
          {/* у подключённой сессии свои ветки появляются после работы с MR (замечания, конфликт) — пушит их человек этой кнопкой */}
          {!isReview && !isPlan && ((!run.imported && !run.task) || run.repos?.length > 0) && <button disabled={active} onClick={act(() => api.devPushMr(run.id))}>Push и MR</button>}
          <span className="spacer" />
          <button disabled={active} onClick={act(() => api.devRemove(run.id))}>{run.task ? (run.repos?.some((x) => !x.shared) || run.planRepos?.some((p) => p.worktree) ? 'Удалить чат и worktree' : 'Убрать из списка') : isReview || isPlan || run.imported ? 'Убрать из списка' : 'Удалить worktree'}</button>
        </div>
        {showTime && <ClaudeTimeBox issueKey={run.key} agentSeconds={Math.round((run.agentMs || 0) / 1000)} />}
        {run.authError && !active && <div style={{ marginTop: 8 }}><LoginHint after="повтори: отправь сообщение в чат или запусти задачу снова" /></div>}
        {(note || run.error) && <div className="err" style={{ margin: '8px 0 0' }}>{note || run.error}</div>}
      </div>
      <div className="chat" ref={logRef}>
        {chat.map((m, idx) => {
          if (m.type === 'act') return (
            <React.Fragment key={idx}>
              <Activity a={m} />
              {m.turnMs != null && <div className="stamp act-stamp">{clock(m.items[m.items.length - 1]?.t)} · <b>этап {durText(m.turnMs)}</b></div>}
            </React.Fragment>
          );
          if (m.type === 'plan') return <PlanCard key={idx} todos={m.todos} />;
          if (m.type === 'note') return <div key={idx} className="chat-note">{m.text}</div>;
          if (m.type === 'user') return (
            <div key={idx} className="msg me">
              <div className="bubble">{m.text}</div>
              <div className="stamp" title={m.t ? new Date(m.t).toLocaleString() : ''}>{clock(m.t)}{m.waitMs != null && <> · ответ через {durText(m.waitMs)}</>}</div>
            </div>
          );
          return (
            <div key={idx} className="msg claude">
              <div className={`bubble ${m.meta?.isError ? 'err-bubble' : ''}`}>
                {/* строки «QUESTION:» показываем в карточке вопросов ниже, а не дважды */}
                {/* у плана английский блок для Jira — в карточке «План задачи», в чате — только русская версия */}
                {renderMd((isPlan ? m.text.replace(/^=== PLAN ===\s*$[\s\S]*?(?:^=== END PLAN ===\s*$|(?![\s\S]))/gm, '_Английский текст для Jira — в карточке «План задачи» ниже._') : m.text).replace(/^\s*(?:[-*]\s+)?\**QUESTION\**\s*:.*$/gim, '').trim())}
                {m.meta && m.meta.costUsd != null && <div className="xs faint">${m.meta.costUsd.toFixed(2)} · {m.meta.turns} ходов</div>}
              </div>
              <div className="stamp" title={m.t ? new Date(m.t).toLocaleString() : ''}>{clock(m.t)}{m.turnMs != null && <> · <b>этап {durText(m.turnMs)}</b></>}</div>
            </div>
          );
        })}
        {run.needsAnswer && (
          <div className="msg claude">
            <div className="who">Claude ждёт ответа</div>
            <div className="bubble ask">
              {(run.questions || []).map((q, i) => <div key={i} className="q">❓ {q}</div>)}
              <div className="xs muted" style={{ marginTop: 6 }}>Ответь ниже — сообщение продолжит эту же сессию.</div>
            </div>
          </div>
        )}
        <PermissionAsks run={run} />
        <FindingsAsks run={run} />
        <ApprovalAsks run={run} />
        {/* решение о публикации плана можно принять и во время разработки */}
        {(!active || run.planAsk?.state === 'ask') && <PlanAsk run={run} />}
        {!run.needsAnswer && <PushWait run={run} onPush={act(() => api.devPushMr(run.id))} />}
        {active && (
          <div className="typing">
            <span className="spark">✻</span>
            <span className="typing-text">{replied ? 'Ответ готов, ещё идёт фоновая команда. Можно писать — она остановится' : run.status === 'queued' ? 'Claude в очереди' : run.status === 'preparing' ? 'Claude готовит рабочую папку' : live ? live.label : 'Claude думает'}</span>
            {!replied && live?.t ? <span className="faint">{durText(now - live.t)}</span> : null}
            {!replied && turnStart ? <b className="stopwatch" title={`ход идёт с ${clock(turnStart)}`}>{stopwatch(now - turnStart)}</b> : null}
          </div>
        )}
      </div>
      <LimitsBar context={run.context} agents={run.agents} procCount={run.procCount} />
      {files.length > 0 && (
        <div className="attachments">
          {files.map((x, i) => (
            <span key={i} className="attach" title={`${x.name} · ${Math.max(1, Math.round(x.file.size / 1024))} КБ`}>
              📎 {x.name}
              <button className="x" title="Убрать" onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))}>×</button>
            </span>
          ))}
        </div>
      )}
      {isReview && !active && (run.reviewSessions || []).length > 1 && (
        <div className="xs muted" style={{ padding: '4px 14px', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          Чат с ревью:
          {run.reviewSessions.map((s) => (
            <button key={s.ref} className={`small ${run.chatRef === s.ref ? 'primary' : ''}`} onClick={act(() => api.devReviewSession(run.id, s.ref))}>{s.ref}</button>
          ))}
        </div>
      )}
      <div className={`composer ${drag ? 'drag' : ''}`}
        onDragOver={(e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setDrag(true); } }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files); }}>
        <input ref={fileRef} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
        <button title="Приложить файлы (можно и вставить скриншот Ctrl+V или перетащить файлы сюда)" disabled={!run.sessionId} onClick={() => fileRef.current?.click()}>📎</button>
        <SkillPicker runId={run.id} msg={msg} setMsg={setMsg} pickerRef={pickerRef} />
        <textarea placeholder={!run.sessionId ? (isReview && (run.reviewSessions || []).length > 1 ? 'Выбери MR выше — сообщение продолжит его сессию ревью' : 'Сессии ещё нет') : run.needsAnswer ? 'Ответь Claude… (Enter — отправить, Shift+Enter — новая строка, Ctrl+V — вставить скриншот)' : 'Сообщение Claude в эту же сессию (Enter — отправить, Shift+Enter — новая строка, Ctrl+V — вставить скриншот)'}
          value={msg} onChange={(e) => setMsg(e.target.value)}
          onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } }}
          onKeyDown={(e) => {
            if (pickerRef.current?.(e)) return;
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (canSend) send(); }
          }} />
        {active && !replied
          ? <button disabled={stopping} title="Остановить Claude. Твоё последнее сообщение вернётся в поле — можно поправить и отправить снова. Уже сделанные правки файлов не откатываются" onClick={cancel}>{stopping ? 'Останавливаю…' : '■ Стоп'}</button>
          : <button className="primary" disabled={!canSend} title={replied ? 'Фоновая команда Claude будет остановлена, сообщение продолжит эту же сессию' : ''} onClick={send}>Отправить</button>}
      </div>
      {diff != null && (
        <Modal wide onClose={() => setDiff(null)}>
          <h3>Diff {run.key}{run.lines?.length ? ` (${run.lines.join(', ')})` : ''}</h3>
          <div className="diff">
            {diff.split('\n').map((l, i) => (
              <div key={i} className={l.startsWith('###') ? 'hd' : l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : ''}>{l || ' '}</div>
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}
/**
 * Подсказка скиллов: «/» в начале сообщения → список скиллов этого запуска (имена из init Claude Code, описания из SKILL.md).
 * ↑/↓ — выбор, Enter или Tab — подставить «/имя », Esc — закрыть. Обработчик клавиш отдаётся полю через pickerRef.
 */
function SkillPicker({ runId, msg, setMsg, pickerRef }) {
  const [skills, setSkills] = useState(null);
  const [idx, setIdx] = useState(0);
  const [closedFor, setClosedFor] = useState(null);
  const q = slashQuery(msg);
  useEffect(() => { setSkills(null); }, [runId]);
  useEffect(() => { if (q != null && skills == null) api.ccSkills(runId).then((l) => setSkills(l || [])).catch(() => setSkills([])); }, [q != null, skills, runId]);
  useEffect(() => { setIdx(0); }, [q]);
  const items = q != null && closedFor !== msg && skills ? filterSkills(skills, q) : [];
  const listRef = useRef(null);
  useEffect(() => { listRef.current?.children[idx]?.scrollIntoView({ block: 'nearest' }); }, [idx]);
  const choose = (s) => { setMsg(`/${s.name} `); setClosedFor(null); };
  pickerRef.current = items.length ? (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setIdx((i) => (i + 1) % items.length); return true; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setIdx((i) => (i - 1 + items.length) % items.length); return true; }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') { e.preventDefault(); choose(items[Math.min(idx, items.length - 1)]); return true; }
    if (e.key === 'Escape') { e.preventDefault(); setClosedFor(msg); return true; }
    return false;
  } : null;
  if (!items.length) return null;
  return (
    <div className="skillpick" ref={listRef}>
      {items.map((s, i) => (
        <div key={s.name} className={`skillpick-item${i === idx ? ' on' : ''}`} onMouseEnter={() => setIdx(i)} onMouseDown={(e) => { e.preventDefault(); choose(s); }}>
          <span className="skillpick-name">/{s.name}</span>
          {s.description && <span className="skillpick-desc">{s.description}</span>}
        </div>
      ))}
    </div>
  );
}

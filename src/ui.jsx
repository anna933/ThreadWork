import React from 'react';
import { mdBlocks, findingsOf } from './md.mjs';
import { splitLinks } from './links.mjs';
import { ruleScope } from './permrule.mjs';
import { planWaits } from './devpick.mjs';

export const api = window.api;

/**
 * Мини-markdown: заголовки #/##, списки «- » (с вложенностью по отступу), **жирный**, `код`, _курсив_.
 * Текст выводится как текст React, без HTML.
 */
export function renderMd(text, opts = {}) {
  // opts.copy — у каждого пункта и абзаца кнопка «копировать» (видна при наведении), копирует текст без разметки.
  const copy = (raw) => (opts.copy ? <CopyBtn text={mdPlain(raw)} /> : null);
  const out = [];
  let list = [];
  const flush = () => { if (list.length) { out.push(<ul key={`u${out.length}`}>{list}</ul>); list = []; } };
  mdBlocks(text).forEach((b, idx) => {
    // блок кода (```powershell …): как есть, моноширинным, с кнопкой «копировать» — команды из ответа копируют целиком
    if (b.type === 'code') {
      flush();
      // находки ревью приходят JSON-блоком для приложения — человеку показываем карточками
      const found = findingsOf(b);
      if (found) { out.push(<FindingsList key={idx} items={found} />); return; }
      out.push(<div key={idx} className={`md-code ${b.lang ? "has-lang" : ""}`}>{b.lang && <span className="md-lang">{b.lang}</span>}<pre><code>{b.text}</code></pre><CopyBtn text={b.text} /></div>);
      return;
    }
    const l = b.text.trimEnd();
    if (!l.trim()) { flush(); return; }
    const m = l.match(/^(\s*)(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (m) {
      const depth = Math.min(3, Math.floor(m[1].length / 2));
      list.push(<li key={idx} style={depth ? { marginLeft: depth * 16, listStyle: 'circle' } : undefined}>{inline(m[2])}{copy(m[2])}</li>);
      return;
    }
    flush();
    const h = l.match(/^(#{1,3})\s+(.*)$/);
    if (h) out.push(h[1].length === 1 ? <h3 key={idx}>{inline(h[2])}</h3> : <h4 key={idx}>{inline(h[2])}</h4>);
    else out.push(<p key={idx}>{inline(l)}{copy(l)}</p>);
  });
  flush();
  return out;
}

const severityTone = (s) => (['critical', 'major'].includes(s) ? 'bad' : 'warn');

/** Находки ревью в тексте ответа: важность, заголовок, файл и строка, текст замечания. */
function FindingsList({ items }) {
  if (!items.length) return <p className="muted">Новых замечаний нет</p>;
  return (
    <div className="findings">
      <div className="small muted">Замечания ревью: {items.length}</div>
      {items.map((f, i) => {
        const place = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '';
        return (
          <div key={i} className="finding-card">
            <div className="finding-head">
              <Chip tone={severityTone(f.severity)}>{f.severity || '—'}</Chip><b>{f.title}</b>
              <CopyBtn text={[f.title, place, mdPlainAll(f.body)].filter(Boolean).join('\n')} />
            </div>
            {place && <div className="finding-place">{place}</div>}
            {f.body && <div>{renderMd(f.body)}</div>}
          </div>
        );
      })}
    </div>
  );
}

/** Текст строки без markdown-разметки: **жирный**, `код`, _курсив_. */
export function mdPlain(s) {
  return String(s || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2')
    .trim();
}

/** Весь markdown-текст как простой: пункты списков — «- …», заголовки без #, разметка снята. */
export function mdPlainAll(text) {
  return mdBlocks(text).map((b) => {
    if (b.type === 'code') return b.text;
    const l = b.text;
    const m = l.match(/^(\s*)(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (m) return `${m[1]}- ${mdPlain(m[2])}`;
    return mdPlain(l.replace(/^#{1,3}\s+/, ''));
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function CopyBtn({ text, label }) {
  const [done, setDone] = React.useState(false);
  async function onCopy(e) {
    e.stopPropagation();
    await api.copy(text);
    setDone(true);
    setTimeout(() => setDone(false), 1200);
  }
  if (label) return <button className="link xs" onClick={onCopy}>{done ? '✓ Скопировано' : label}</button>;
  return <button className={`copyline ${done ? 'done' : ''}`} title="Копировать" onClick={onCopy}>{done ? '✓' : '⧉'}</button>;
}

/** Ссылка из текста ответа: открывается во внешнем браузере (MR, задачи Jira и т.п.). */
function Link({ url, children }) {
  return <a href={url} title={url} onClick={(e) => { e.preventDefault(); e.stopPropagation(); open(url); }}>{children}</a>;
}

/** Ссылки в куске текста → <a>, остальное как есть. */
function linkify(s, key) {
  const parts = splitLinks(s);
  if (parts.length === 1 && !parts[0].url) return s;
  return <React.Fragment key={key}>{parts.map((p, i) => (p.url ? <Link key={i} url={p.url}>{p.text}</Link> : p.text))}</React.Fragment>;
}

function inline(s) {
  return s.split(/(\*\*[^*]+\*\*|`[^`]+`|(?:^|\s)_[^_]+_(?=\s|$))/g).map((part, k) => {
    if (!part) return null;
    if (/^\*\*.+\*\*$/.test(part)) return <b key={k}>{linkify(part.slice(2, -2))}</b>;
    if (/^`.+`$/.test(part)) {
      const code = part.slice(1, -1);
      // `https://…` целиком — тоже ссылка
      return /^https?:\/\/\S+$/.test(code) ? <Link key={k} url={code}><code>{code}</code></Link> : <code key={k}>{code}</code>;
    }
    const it = part.match(/^(\s?)_(.+)_$/);
    if (it) return <span key={k}>{it[1]}<i>{linkify(it[2])}</i></span>;
    return linkify(part, k);
  });
}

export function Chip({ tone = 'neu', children, title, onClick }) {
  const cls = `chip c-${tone}`;
  return onClick
    ? <button className={cls} title={title} onClick={(e) => { e.stopPropagation(); onClick(e); }}>{children}</button>
    : <span className={cls} title={title}>{children}</span>;
}

export function Bar({ percent, over }) {
  return <div className="bar"><i className={over ? 'over' : ''} style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} /></div>;
}

export function Modal({ children, onClose, wide }) {
  return (
    <div className="modalwrap" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`}>{children}</div>
    </div>
  );
}

export function open(url) { if (url) api.openExternal(url); }

export function ago(ts) {
  if (!ts) return '';
  const t = typeof ts === 'number' ? ts : Date.parse(ts);
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'только что';
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  return `${Math.round(s / 86400)} дн назад`;
}

export function fmtDur(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  if (!h) return `${m}м`;
  return m ? `${h}ч ${m}м` : `${h}ч`;
}

/** Код Jira-формата для ворклога: 1h 30m */
export function jiraDur(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return [h ? `${h}h` : '', m ? `${m}m` : ''].filter(Boolean).join(' ') || '15m';
}

export const RUN_STATUS = {
  idle: ['neu', 'ожидает'], queued: ['neu', 'в очереди'], preparing: ['acc', 'готовит worktree'], running: ['acc', 'работает'],
  done: ['ok', 'готово'], failed: ['bad', 'ошибка'], stopped: ['neu', 'остановлено'], interrupted: ['warn', 'прервано'],
};

export function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** Нерешённые замечания ревью к моим MR задачи: люди (ждут ответа) + находки /mr-review. */
export function reviewFindings(i) {
  const out = { total: 0, human: 0, mrReview: 0, bySeverity: {} };
  for (const m of i.mrs) {
    const a = m.author;
    if (!a || m.state !== 'opened') continue;
    out.human += a.todo.length + a.general.length;
    out.mrReview += (a.selfFindings || []).length;
    for (const t of [...a.todo, ...(a.selfFindings || [])]) if (t.severity) out.bySeverity[t.severity] = (out.bySeverity[t.severity] || 0) + 1;
  }
  out.total = out.human + out.mrReview;
  return out;
}

/** Короткий статус MR для карточки: [tone, text] */
export function mrStatus(m) {
  if (m.state === 'merged') return ['ok', 'merged'];
  if (m.state !== 'opened') return ['neu', m.state];
  const conflict = m.blockers?.some((b) => b.code === 'conflict' || b.code === 'need_rebase');
  if (m.error) return ['neu', 'нет данных'];
  if (m.mine && m.author) {
    const a = m.author;
    const human = a.todo.length + a.general.length;
    if (conflict) return ['bad', m.approvedOk ? 'approved · конфликт' : 'конфликт'];
    if (human) return ['bad', `${human} ждут меня`];
    if (a.selfFindings?.length) return ['bad', `${a.selfFindings.length} ${plural(a.selfFindings.length, 'замечание', 'замечания', 'замечаний')} mr-review`];
    // ответы уже есть, треды не решены — от тебя ничего не ждёт, осталось зарезолвить
    if (a.selfAnswered?.length) return ['warn', `${a.selfAnswered.length} отвечено, не решено`];
    if (a.waiting.length) return ['warn', `${a.waiting.length} ждут ревьюера`];
    if (m.approvedOk) return ['ok', 'approved'];
    // ревью пройдено (замечания решены или их не было), апрува нет — а он нужен на любой MR
    if (a.state === 'resolved' || a.state === 'clean') return ['warn', 'ждёт апрува'];
    if (a.botOpen.length) return ['neu', `${a.botOpen.length} Duo`];
    return ['neu', 'не смотрели'];
  }
  if (m.review) {
    const map = {
      not_reviewed: ['bad', 'не просмотрено'], author_replied: ['warn', 'автор ответил'], new_commits: ['warn', 'новые коммиты'],
      resolved_not_approved: ['warn', 'решено, апрувнуть?'], waiting_author: ['neu', 'жду автора'], approved: ['ok', 'мой апрув стоит'],
    };
    let s = map[m.review.state] || ['neu', m.review.state];
    if (m.review.state === 'approved' && m.review.commitsAfterApproval) s = [s[0], `${s[1]} · были коммиты после апрува`];
    return conflict ? [s[0], `${s[1]} · конфликт`] : s;
  }
  if (conflict) return ['bad', 'конфликт'];
  if (m.approvedOk) return ['ok', 'approved'];
  return ['neu', m.draft ? 'draft' : 'открыт'];
}

/*
 * Модель и усилие ревью. Общие — на вкладке «Ревью» (reviewModel / reviewEffort);
 * у задачи можно выбрать свои — reviewModelByKey: { [key]: { model, effort } }. Своего выбора нет — берутся общие.
 */
const REVIEW_EVT = 'review-model-change';
const readByKey = () => { try { return JSON.parse(localStorage.getItem('reviewModelByKey') || '{}') || {}; } catch { return {}; } };

export function reviewChoice(key) {
  const own = key ? readByKey()[key] : null;
  if (own) return { model: own.model || '', effort: own.effort || '', own: true };
  return { model: localStorage.getItem('reviewModel') || '', effort: localStorage.getItem('reviewEffort') || '', own: false };
}

/** Записать выбор: key — для задачи (null — сбросить к общему), без key — общий. */
export function setReviewChoice(key, patch) {
  if (key) {
    const all = readByKey();
    if (patch === null) delete all[key];
    else { const cur = reviewChoice(key); all[key] = { model: cur.model, effort: cur.effort, ...patch }; }
    localStorage.setItem('reviewModelByKey', JSON.stringify(all));
  } else {
    if ('model' in patch) localStorage.setItem('reviewModel', patch.model);
    if ('effort' in patch) localStorage.setItem('reviewEffort', patch.effort);
  }
  window.dispatchEvent(new Event(REVIEW_EVT));
}

export function useReviewChoice(key) {
  const [c, setC] = React.useState(() => reviewChoice(key));
  React.useEffect(() => {
    const upd = () => setC(reviewChoice(key));
    upd();
    window.addEventListener(REVIEW_EVT, upd);
    return () => window.removeEventListener(REVIEW_EVT, upd);
  }, [key]);
  return c;
}

/** Выбор модели ревью для одной задачи; «×» — вернуть общий выбор с вкладки «Ревью». */
export function TaskReviewModel({ taskKey }) {
  const c = useReviewChoice(taskKey);
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }} onClick={(e) => e.stopPropagation()}
      title={c.own ? `Своя модель ревью для ${taskKey}` : 'Модель ревью общая (вкладка «Ревью») — выбери, чтобы задать свою для этой задачи'}>
      <ModelPicker model={c.model} effort={c.effort}
        onModel={(m) => setReviewChoice(taskKey, { model: m })} onEffort={(v) => setReviewChoice(taskKey, { effort: v })} />
      {c.own && <button className="link xs" title="Вернуть общую модель ревью" onClick={() => setReviewChoice(taskKey, null)}>×</button>}
    </span>
  );
}

/**
 * Саморевью: /mr-review по моим открытым MR задачи, параллельно, с публикацией.
 * Пропускает MR, где mr-review Summary уже есть на текущей ревизии (то же проверяет merge-gate).
 */
export function SelfReviewButton({ i, run, go }) {
  const { model, effort } = useReviewChoice(i.key);
  const mine = i.mrs.filter((m) => m.mine && m.state === 'opened');
  if (!mine.length) return null;
  const todo = mine.filter((m) => !m.mrReview?.current);
  // в чате задачи саморевью — одно из заданий: чип и блокировка только пока идёт оно само (иначе встанет в очередь)
  const reviewing = run && (run.line === 'review' || ['review', 'publish'].includes(run.kind));
  const busy = reviewing && ['queued', 'preparing', 'running'].includes(run.status);
  async function start(list) {
    try {
      const r = await api.devReview(i.key, i.summary, list.map((m) => mrForRunner(m, i.key, i.summary)), model, true, effort);
      go('dev', { id: r.id });
    } catch (e) { alert(e.message); }
  }
  const [tone, text] = run ? RUN_STATUS[run.status] || ['neu', run.status] : [];
  return (
    <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
      {reviewing && <Chip tone={tone} onClick={() => go('dev', { id: run.id })}>ревью Claude: {text}</Chip>}
      {!busy && <TaskReviewModel taskKey={i.key} />}
      {busy ? null : todo.length > 0 ? (
        <button className="small"
          title={`/mr-review параллельно: ${todo.map((m) => m.ref).join(', ')}${todo.length < mine.length ? ` · уже есть на текущей ревизии: ${mine.filter((m) => m.mrReview?.current).map((m) => m.ref).join(', ')}` : ''} · модель: ${model ? modelName(model) : 'по умолчанию Claude Code'} · усилие: ${effort || 'по умолчанию'} · замечания публикуются сразу`}
          onClick={(e) => { e.stopPropagation(); start(todo); }}>
          ▶ Саморевью ({todo.length})
        </button>
      ) : (
        <span className="xs muted">
          mr-review на текущей ревизии есть ·{' '}
          <button className="link xs" onClick={(e) => { e.stopPropagation(); start(mine); }}>повторить</button>
        </span>
      )}
    </span>
  );
}

/** Открыть в браузере все открытые MR задачи (если открытых нет — все, что есть). */
export function OpenAllMrsButton({ mrs }) {
  const opened = (mrs || []).filter((m) => m.state === 'opened' && m.url);
  const list = opened.length ? opened : (mrs || []).filter((m) => m.url);
  if (!list.length) return null;
  return (
    <button className="small" title={list.map((m) => m.ref).join(', ')}
      onClick={(e) => { e.stopPropagation(); list.forEach((m) => open(m.url)); }}>
      {list.length > 1 ? `Открыть все MR (${list.length}) ↗` : 'Открыть ↗'}
    </button>
  );
}

/** Запуск ждёт меня: вопрос агента, «ставить ли апрув» или «публиковать ли новые замечания». */
export const pendingAsks = (r) => (r?.approvalAsks || []).filter((a) => a.state === 'ask');
export const pendingFindings = (r) => (r?.findingAsks || []).filter((a) => a.state === 'ask');
export const pendingPlan = planWaits;
export const pendingPermissions = (r) => (r?.permissionAsks || []).filter((a) => a.state === 'ask');
export const runWaits = (r) => !!r?.needsAnswer || pendingPermissions(r).length > 0 || pendingAsks(r).length > 0 || pendingFindings(r).length > 0 || pendingPlan(r);

/**
 * Раунд 3+ ревью: новые замечания пришли мне на решение — отмечаю, какие публиковать.
 * compact — строкой для вкладки «Ревью» (ведёт в чат запуска).
 */
export function FindingsAsks({ run, compact = false, go }) {
  const asks = pendingFindings(run);
  const [picked, setPicked] = React.useState({}); // ref → Set индексов
  const [busy, setBusy] = React.useState('');
  if (!asks.length) return null;
  if (compact) {
    const n = asks.reduce((s, a) => s + a.findings.length, 0);
    return <Chip tone="bad" onClick={() => go?.('dev', { id: run.id })}>❓ {n} новых замечаний — решить</Chip>;
  }
  const sel = (a) => picked[a.ref] ?? new Set(a.findings.map((_, i) => i));
  async function decide(a, indices) {
    setBusy(a.ref);
    try { await api.devDecideFindings(run.id, a.ref, indices); } catch (e) { alert(e.message); } finally { setBusy(''); }
  }
  return asks.map((a) => {
    const s = sel(a);
    return (
      <div key={a.ref} className="msg claude">
        <div className="who">Ревью {a.ref} · раунд {a.round} — новые замечания ждут твоего решения</div>
        <div className="bubble ask">
          <div className="small muted" style={{ marginBottom: 6 }}>В GitLab пока ничего не опубликовано. Отметь, что публиковать; Summary и merge gate агент сделает после твоего решения.</div>
          {a.findings.map((f, i) => (
            <label key={i} className="finding-row">
              <input type="checkbox" checked={s.has(i)} onChange={() => {
                const n = new Set(s);
                n.has(i) ? n.delete(i) : n.add(i);
                setPicked({ ...picked, [a.ref]: n });
              }} />
              <div style={{ minWidth: 0 }}>
                <Chip tone={severityTone(f.severity)}>{f.severity || '—'}</Chip>
                <b>{f.title}</b>{f.file ? <span className="faint xs"> · {f.file}{f.line ? `:${f.line}` : ''}</span> : null}
                {f.body && <div className="small" style={{ whiteSpace: 'pre-wrap', marginTop: 2 }}>{f.body}</div>}
              </div>
            </label>
          ))}
          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', marginTop: 8 }}>
            <button className="small" disabled={busy === a.ref} onClick={() => decide(a, [])}>Не публиковать</button>
            <button className="small primary" disabled={busy === a.ref || !s.size} onClick={() => decide(a, [...s].sort((x, y) => x - y))}>Опубликовать выбранные ({s.size})</button>
          </div>
        </div>
      </div>
    );
  });
}

/** Вопрос «Замечаний больше нет — поставить апрув?» с кнопками Да / Нет. compact — строкой для вкладки «Ревью». */
/**
 * План задачи («Составить план»): пока есть вопросы — черновик; без вопросов — кнопка «Опубликовать в Jira»:
 * комментарий пишет ThreadWork только после подтверждения человека. Агента просим в Jira не писать, чтобы не было дублей.
 */
export function PlanAsk({ run }) {
  const a = run?.planAsk;
  const [busy, setBusy] = React.useState(false);
  if (!a || a.state === 'draft') return null;
  async function answer(yes, mode) {
    setBusy(true);
    try { await api.devPublishPlan(run.id, yes, mode); } catch (e) { alert(e.message); } finally { setBusy(false); }
  }
  return (
    <div className="msg claude">
      <div className="who">План задачи {run.key}</div>
      <div className={`bubble ${a.state === 'ask' ? 'ask approve' : ''}`}>
        {a.state === 'ask' && (
          <div className="approve-row">
            <span>{a.replaceId ? 'Вопросов нет. В Jira уже есть план ThreadWork — замени его этим или добавь новым комментарием.' : 'Вопросов нет. Проверь план и опубликуй его комментарием в Jira.'}</span>
            <span style={{ display: 'inline-flex', gap: 6 }}>
              {a.replaceId
                ? <>
                    <button className="small primary" disabled={busy} title="Текст прошлого комментария с планом заменяется этим планом" onClick={() => answer(true, 'replace')}>Заменить план в Jira</button>
                    <button className="small" disabled={busy} onClick={() => answer(true, 'new')}>Новым комментарием</button>
                  </>
                : <button className="small primary" disabled={busy} onClick={() => answer(true)}>Опубликовать в Jira</button>}
              <button className="small" disabled={busy} onClick={() => answer(false)}>Не публиковать</button>
            </span>
          </div>
        )}
        {a.state === 'published' && (
          <div className="xs" style={{ marginBottom: 4 }}>✓ {a.replaced ? 'План в Jira заменён' : 'Опубликовано в Jira'}{a.url && <> · <a href="#" onClick={(e) => { e.preventDefault(); open(a.url); }}>открыть комментарий</a></>}</div>
        )}
        {a.state === 'declined' && <div className="xs muted" style={{ marginBottom: 4 }}>В Jira не публиковался</div>}
        {/* идёт или прошла разработка — текст свёрнут, чтобы не заслонял ход работы */}
        <details open={pendingPlan(run)}>
          <summary className="xs">Текст для Jira (на английском)</summary>
          {renderMd(a.text)}
        </details>
      </div>
    </div>
  );
}

export function ApprovalAsks({ run, compact = false }) {
  const asks = pendingAsks(run);
  // апрув не предложен (critical/major в ревью) и «Нет» на апрув — в чате, чтобы было видно, почему и что дальше
  const blocked = compact ? [] : (run?.approvalAsks || []).filter((a) => a.state === 'blocked');
  const declined = compact ? [] : (run?.approvalAsks || []).filter((a) => a.state === 'declined');
  const [busy, setBusy] = React.useState('');
  if (!asks.length && !blocked.length && !declined.length) return null;
  async function answer(ref, yes) {
    setBusy(ref);
    try { await api.devApprove(run.id, ref, yes); } catch (e) { alert(e.message); } finally { setBusy(''); }
  }
  if (compact) {
    return asks.map((a) => (
      <span key={a.ref} style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
        <button className="small primary" disabled={busy === a.ref} title={`Замечаний больше нет — поставить апрув на ${a.ref}`} onClick={(e) => { e.stopPropagation(); answer(a.ref, true); }}>✓ Апрув {a.ref}</button>
        <button className="small" disabled={busy === a.ref} title="Не ставить" onClick={(e) => { e.stopPropagation(); answer(a.ref, false); }}>✕</button>
      </span>
    ));
  }
  const link = (a) => <a href="#" onClick={(e) => { e.preventDefault(); open(a.url); }}>{a.ref}</a>;
  return (
    <>
      {blocked.length > 0 && (
        <div className="msg claude">
          <div className="who">Ревью закончено, замечания опубликованы — апрув пока не предлагаю</div>
          <div className="bubble ask">
            {blocked.map((a) => (
              <div key={a.ref} className="q">• {link(a)}: {(a.reasons || []).join('; ')}</div>
            ))}
            <div className="xs muted" style={{ marginTop: 6 }}>Публиковать ничего не нужно — замечания уже в GitLab и ждут автора. Когда он исправит, запусти «Повторное ревью»: исправленные треды закроются, и, если открытых не останется, приложение спросит про апрув. Тред, который не считаешь блокером, можно закрыть в GitLab или попросить Claude сообщением ниже — оно продолжит сессию ревью.</div>
          </div>
        </div>
      )}
      {declined.length > 0 && (
        <div className="msg claude">
          <div className="who">Апрув не поставлен</div>
          <div className="bubble">
            {declined.map((a) => <div key={a.ref} className="small">{link(a)} — без апрува.</div>)}
            <div className="xs muted" style={{ marginTop: 4 }}>Напиши ниже, что не так (например, «оставь замечание про …»), — сообщение продолжит сессию ревью{run?.chatRef ? ` ${run.chatRef}` : ''}.</div>
          </div>
        </div>
      )}
      {asks.length > 0 && (
    <div className="msg claude">
      <div className="who">Ревью закончено</div>
      <div className="bubble ask approve">
        {asks.map((a) => (
          <div key={a.ref} className="approve-row">
            <span>Замечаний больше нет. Поставить апрув на <a href="#" onClick={(e) => { e.preventDefault(); open(a.url); }}>{a.ref}</a>?</span>
            <span style={{ display: 'inline-flex', gap: 6 }}>
              <button className="small primary" disabled={busy === a.ref} onClick={() => answer(a.ref, true)}>Да, апрувнуть</button>
              <button className="small" disabled={busy === a.ref} onClick={() => answer(a.ref, false)}>Нет</button>
            </span>
          </div>
        ))}
      </div>
    </div>
      )}
    </>
  );
}

/**
 * Запросы разрешений агента (claude -p): действие не разрешено правилами Claude Code, агент ждёт ответа здесь.
 * «Разрешить» — один раз; «…до конца запуска» — такие же действия дальше без вопросов по правилу из поля;
 * «…навсегда» — то же правило ещё и в permissions.allow файла ~/.claude/settings.json (после подтверждения).
 * Правило: варианты по словам команды и подсказка модели (✨ ИИ, приходит через пару секунд); его можно поправить руками.
 * «Отказать» — Claude получит отказ и причину, если её написать.
 */
export function PermissionAsks({ run }) {
  const asks = pendingPermissions(run);
  const [busy, setBusy] = React.useState('');
  const [why, setWhy] = React.useState({});
  const [pick, setPick] = React.useState({});
  if (!asks.length) return null;
  const variants = (a) => (a.rules?.length ? a.rules : [a.rule]);
  const ruleOf = (a) => (pick[a.id] ?? variants(a)[0]).trim();
  async function answer(a, decision) {
    const rule = ruleOf(a);
    if (decision === 'forever' && !window.confirm(`В ~/.claude/settings.json, в список permissions.allow, добавится строка:\n\n    "${rule}"\n\nЭто разрешит ${ruleScope(rule)} — без вопросов, и агентам ThreadWork, и твоим обычным сессиям Claude Code. Убрать — удалить строку из файла.\n\nДобавить?`)) return;
    setBusy(a.id);
    try { await api.devPermission(run.id, a.id, decision, decision === 'deny' ? (why[a.id] || '') : '', decision === 'always' || decision === 'forever' ? rule : ''); } catch (e) { alert(e.message); } finally { setBusy(''); }
  }
  return asks.map((a) => (a.questions?.length ? <QuestionAsk key={a.id} run={run} a={a} /> : (
    <div key={a.id} className="msg claude">
      <div className="who">🔐 Claude просит разрешение{a.tag ? ` · ${a.tag}` : ''} — работа ждёт ответа</div>
      <div className="bubble ask perm">
        <div className="q">{a.title}</div>
        {a.description && <div className="small muted">{a.description}</div>}
        {a.detail && <pre className="perm-detail">{a.detail}</pre>}
        <div className="perm-rule">
          <span className="xs muted">Правило:</span>
          {variants(a).map((v) => (
            <button key={v} className={`small${ruleOf(a) === v ? ' primary' : ''}`} title={ruleScope(v)} onClick={() => setPick((cur) => ({ ...cur, [a.id]: v }))}>
              {v === a.aiRule ? '✨ ' : ''}{v}
            </button>
          ))}
          {a.aiPending && <span className="xs muted">✨ ИИ подбирает правило…</span>}
          {!a.aiPending && a.aiError && <span className="xs muted" title={a.aiError}>ИИ не подсказал</span>}
        </div>
        <input className="perm-why perm-rule-input" value={pick[a.id] ?? variants(a)[0]} spellCheck={false} title="Можно поправить: так правило попадёт в «до конца запуска» и в settings.json"
          onChange={(e) => setPick((cur) => ({ ...cur, [a.id]: e.target.value }))} />
        <div className="xs muted">Разрешит {ruleScope(ruleOf(a))}</div>
        <input className="perm-why" placeholder="Причина отказа для Claude (необязательно)" value={why[a.id] || ''}
          onChange={(e) => setWhy((cur) => ({ ...cur, [a.id]: e.target.value }))}
          onKeyDown={(e) => { if (e.key === 'Enter') answer(a, 'deny'); }} />
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
          <button className="small primary" disabled={busy === a.id} onClick={() => answer(a, 'allow')}>Разрешить</button>
          <button className="small" disabled={busy === a.id} title={`Дальше в этом запуске разрешать без вопросов всё, что подходит под ${ruleOf(a)}`} onClick={() => answer(a, 'always')}>По правилу до конца запуска</button>
          <button className="small" disabled={busy === a.id} title={`Добавить ${ruleOf(a)} в permissions.allow файла ~/.claude/settings.json — больше не спрашивать ни в каких запусках`} onClick={() => answer(a, 'forever')}>По правилу навсегда</button>
          <button className="small" disabled={busy === a.id} onClick={() => answer(a, 'deny')}>Отказать</button>
        </div>
        <div className="xs muted" style={{ marginTop: 6 }}>«Навсегда» записывает правило в permissions.allow файла ~/.claude/settings.json — оттуда разрешения берут агенты и обычный Claude Code. Убрать правило можно там же.</div>
      </div>
    </div>
  )));
}

/**
 * Вопрос агента (AskUserQuestion): варианты кнопками с описаниями, «Другое» — свой ответ текстом, у multiSelect — несколько.
 * «Ответить» доступна, когда отвечено на все вопросы; ответы уходят Claude как answers. «Не отвечать» — отказ с причиной.
 */
function QuestionAsk({ run, a }) {
  const [sel, setSel] = React.useState({}); // вопрос → [метки]
  const [other, setOther] = React.useState({}); // вопрос → свой текст
  const [why, setWhy] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const toggle = (q, label) => {
    // один ответ: вариант заменяет текст «Другое», иначе Claude получит оба
    if (!q.multiSelect) setOther((cur) => ({ ...cur, [q.question]: '' }));
    setSel((cur) => {
      const was = cur[q.question] || [];
      const next = q.multiSelect ? (was.includes(label) ? was.filter((x) => x !== label) : [...was, label]) : [label];
      return { ...cur, [q.question]: next };
    });
  };
  const picks = Object.fromEntries(a.questions.map((q) => [q.question, [...(sel[q.question] || []), ...(other[q.question]?.trim() ? [other[q.question].trim()] : [])]]));
  const ready = a.questions.every((q) => picks[q.question].length);
  async function send(decision) {
    setBusy(true);
    try { await api.devPermission(run.id, a.id, decision, decision === 'deny' ? why : '', '', decision === 'answer' ? picks : null); } catch (e) { alert(e.message); } finally { setBusy(false); }
  }
  return (
    <div className="msg claude">
      <div className="who">❓ Claude спрашивает{a.tag ? ` · ${a.tag}` : ''} — работа ждёт ответа</div>
      <div className="bubble ask perm">
        {a.questions.map((q) => (
          <div key={q.question} className="qa">
            <div className="q">{q.header && <span className="qa-head">{q.header}</span>}{q.question}{q.multiSelect && <span className="xs muted"> · можно несколько</span>}</div>
            <div className="qa-opts">
              {q.options.map((o) => (
                <button key={o.label} className={`qa-opt${(sel[q.question] || []).includes(o.label) ? ' on' : ''}`} onClick={() => toggle(q, o.label)}>
                  <b>{o.label}</b>{o.description && <span className="xs muted">{o.description}</span>}
                </button>
              ))}
            </div>
            <input className="perm-why" placeholder="Другое — свой ответ (необязательно)" value={other[q.question] || ''}
              onChange={(e) => { const v = e.target.value; setOther((cur) => ({ ...cur, [q.question]: v })); if (v.trim() && !q.multiSelect) setSel((cur) => ({ ...cur, [q.question]: [] })); }} />
          </div>
        ))}
        <input className="perm-why" placeholder="Причина, если не отвечать (необязательно)" value={why} onChange={(e) => setWhy(e.target.value)} />
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
          <button className="small primary" disabled={busy || !ready} title={ready ? '' : 'Ответь на все вопросы'} onClick={() => send('answer')}>Ответить</button>
          <button className="small" disabled={busy} onClick={() => send('deny')}>Не отвечать</button>
        </div>
      </div>
    </div>
  );
}

/** Нерешённые замечания ревьюеров к моим MR задачи, которые ждут моего ответа: люди, /mr-review и Duo. */
export function reviewerThreads(i) {
  return i.mrs
    .filter((m) => m.mine && m.state === 'opened' && m.author)
    // мои замечания саморевью, на которые уже ответили, но тред не решён — их тоже: проверить и резолвить
    .map((m) => ({ m, threads: [...(m.author.selfFindings || []), ...(m.author.selfAnswered || []).map((t) => ({ ...t, answered: true })), ...m.author.todo, ...m.author.general, ...(m.author.botOpen || []).map((t) => ({ ...t, bot: true }))] }))
    .filter((x) => x.threads.length);
}

/**
 * «Исправить замечания»: Claude в сессии разработки задачи проходит по каждому замечанию,
 * исправляет, пушит ветку MR и отвечает в тредах GitLab.
 */
export function FixReviewButton({ i, runs = [], go }) {
  const withThreads = reviewerThreads(i);
  if (!i.assignedToMe || !withThreads.length) return null;
  const n = withThreads.reduce((s, x) => s + x.threads.length, 0);
  // есть и замечания, и конфликт — одна кнопка: агент сначала разрешает конфликт, потом исправляет замечания
  const conflictOf = (m) => m.mine && m.state === 'opened' && m.blockers?.some((b) => b.code === 'conflict');
  const items = [
    ...withThreads.map((x) => ({ ...x, conflict: conflictOf(x.m) })),
    ...i.mrs.filter((m) => conflictOf(m) && !withThreads.some((x) => x.m.id === m.id)).map((m) => ({ m, threads: [], conflict: true })),
  ];
  const conflicts = items.filter((x) => x.conflict);
  const busy = runs.some((r) => r.line !== 'review' && ['queued', 'preparing', 'running'].includes(r.status));
  async function start(e) {
    e.stopPropagation();
    try {
      const res = await api.devFixReview(i.key, i.summary, items.map(({ m, threads, conflict }) => ({ mr: mrForRunner(m, i.key, i.summary), threads, conflict })));
      go('dev', { id: res[0]?.id });
    } catch (err) { alert(err.message); }
  }
  return (
    <button className="small" disabled={busy}
      title={`Claude в сессии разработки задачи ${conflicts.length ? `сначала разрешит конфликт (${conflicts.map((x) => x.m.ref).join(', ')}) merge целевой ветки, потом ` : ''}исправит замечания (${withThreads.map(({ m, threads }) => `${m.ref}: ${threads.length}`).join(', ')}), запушит ветки MR и ответит в каждом треде GitLab. Треды ревьюеров не резолвит. Непонятное — спросит.`}
      onClick={start}>
      {busy ? 'Claude работает…' : `🛠 Исправить замечания (${n})${conflicts.length ? ' и конфликт' : ''}`}
    </button>
  );
}

export function mrForRunner(m, key, summary) {
  return { key, summary, ref: m.ref, iid: m.iid, projectId: m.projectId, projectPath: m.projectPath, source_branch: m.source_branch, target_branch: m.target_branch, url: m.url, sha: m.sha };
}

// Усилие (effort) — подписи как в меню Claude
export const EFFORT_LABELS = { low: 'Низкий', medium: 'Средний', high: 'Высокий', xhigh: 'Очень высокий', max: 'Максимальный' };
let modelsCache = null;

/** Метка модели по значению: claude-opus-5-5 → Opus 5.5, opus[1m] → Opus · 1M */
export function modelName(v, catalog) {
  if (!v) return '';
  const all = [...(catalog?.main || []), ...(catalog?.other || [])];
  const hit = all.find((m) => m.id === v.replace(/\[[^\]]*\]$/, ''));
  const base = hit ? hit.label : v.replace(/\[[^\]]*\]$/, '').replace(/^claude-/, '');
  return base.charAt(0).toUpperCase() + base.slice(1) + (/\[1m\]/i.test(v) ? ' · 1M' : '');
}

/**
 * Выбор модели и усилия как в Claude: основные модели, «Уровень усилий ›», «Другие модели ›».
 * Список моделей — из кэша Claude Code (~/.claude.json). Пустое значение — по умолчанию Claude Code.
 */
export function ModelPicker({ model, effort, onModel, onEffort }) {
  const [open, setOpen] = React.useState(false);
  const [sub, setSub] = React.useState('');
  const [cat, setCat] = React.useState(modelsCache);
  const ref = React.useRef(null);
  React.useEffect(() => { if (!cat) api.ccModels().then((c) => { modelsCache = c; setCat(c); }).catch(() => setCat({ main: [], other: [] })); }, []);
  React.useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) { setOpen(false); setSub(''); } };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const defModel = cat?.defaultModel ? modelName(cat.defaultModel, cat) : 'Claude Code';
  const defEffort = cat?.defaultEffort ? EFFORT_LABELS[cat.defaultEffort] || cat.defaultEffort : '';
  const shownModel = model ? modelName(model, cat) : `по умолчанию (${defModel})`;
  const shownEffort = effort ? EFFORT_LABELS[effort] || effort : defEffort ? `${defEffort}` : 'по умолчанию';
  const pick = (fn, v) => { fn(v); setOpen(false); setSub(''); };
  const isOther = model && (cat?.other || []).some((m) => m.id === model);
  return (
    <span className="mpick" ref={ref}>
      <button className="small mpick-btn" onClick={() => { setOpen(!open); setSub(''); }} title="Модель и уровень усилий (effort) Claude">
        {shownModel} <span className="mpick-eff">{shownEffort}</span> ▾
      </button>
      {open && (
        <div className="mpick-menu">
          <div className={`mpick-item${!model ? ' on' : ''}`} onClick={() => pick(onModel, '')} onMouseEnter={() => setSub('')}>
            <span>По умолчанию <span className="muted">· {defModel}</span></span>{!model && <span className="mpick-check">✓</span>}
          </div>
          {(cat?.main || []).map((m) => (
            <div key={m.id} className={`mpick-item${model === m.id ? ' on' : ''}`} onClick={() => pick(onModel, m.id)} onMouseEnter={() => setSub('')}>
              <span>{m.label}</span>{model === m.id && <span className="mpick-check">✓</span>}
            </div>
          ))}
          <div className="mpick-sep" />
          <div className={`mpick-item${sub === 'effort' ? ' hover' : ''}`} onMouseEnter={() => setSub('effort')} onClick={() => setSub('effort')}>
            <span>Уровень усилий</span><span className="muted">{shownEffort} ›</span>
          </div>
          <div className="mpick-sep" />
          <div className={`mpick-item${sub === 'other' ? ' hover' : ''}`} onMouseEnter={() => setSub('other')} onClick={() => setSub('other')}>
            <span>Другие модели{isOther ? ` · ${modelName(model, cat)}` : ''}</span><span className="muted">›</span>
          </div>
          {sub === 'effort' && (
            <div className="mpick-menu mpick-sub" style={{ top: 0 }}>
              <div className={`mpick-item${!effort ? ' on' : ''}`} onClick={() => pick(onEffort, '')}>
                <span>По умолчанию{defEffort ? <span className="muted"> · {defEffort}</span> : null}</span>{!effort && <span className="mpick-check">✓</span>}
              </div>
              {Object.entries(EFFORT_LABELS).map(([v, t]) => (
                <div key={v} className={`mpick-item${effort === v ? ' on' : ''}`} onClick={() => pick(onEffort, v)}>
                  <span>{t}</span>{effort === v && <span className="mpick-check">✓</span>}
                </div>
              ))}
              <div className="xs muted" style={{ padding: '4px 10px' }}>выше — глубже и дороже по токенам</div>
            </div>
          )}
          {sub === 'other' && (
            <div className="mpick-menu mpick-sub" style={{ top: 0 }}>
              {(cat?.other || []).length === 0 && <div className="xs muted" style={{ padding: '6px 10px' }}>Claude Code не прислал других моделей</div>}
              {(cat?.other || []).map((m) => (
                <div key={m.id} className={`mpick-item${model === m.id ? ' on' : ''}`} onClick={() => pick(onModel, m.id)}>
                  <span>{m.label}</span>{model === m.id && <span className="mpick-check">✓</span>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </span>
  );
}

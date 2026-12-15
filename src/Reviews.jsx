import React, { useState } from 'react';
import { api, Chip, open, mrStatus, mrForRunner, RUN_STATUS, SelfReviewButton, OpenAllMrsButton, FixReviewButton, ApprovalAsks, FindingsAsks } from './ui.jsx';
import { MrBox } from './Board.jsx';

// Пустое значение — модель по умолчанию из настроек Claude Code (~/.claude/settings.json)
const REVIEW_MODELS = [
  ['', 'По умолчанию Claude Code'],
  ['opus[1m]', 'Opus · 1M контекст'],
  ['opus', 'Opus'],
  ['sonnet', 'Sonnet'],
  ['haiku', 'Haiku — быстро и дёшево'],
];

// Усилие (effort): чем выше, тем глубже думает модель и тем больше токенов уходит
export const EFFORTS = [
  ['', 'По умолчанию Claude Code'],
  ['low', 'low — дёшево'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
  ['max', 'max — дорого'],
];

export default function Reviews({ state, board, go, runsByKey = {} }) {
  const [mode, setMode] = useState('review');
  const [level, setLevel] = useState(0);
  const [who, setWho] = useState('humans');
  const [model, setModel] = useState(() => localStorage.getItem('reviewModel') || '');
  const pickModel = (m) => { localStorage.setItem('reviewModel', m); setModel(m); };
  const [effort, setEffort] = useState(() => localStorage.getItem('reviewEffort') || '');
  const pickEffort = (v) => { localStorage.setItem('reviewEffort', v); setEffort(v); };

  return (
    <div className="scroll">
      <div className="toolbar">
        <div className="seg">
          <button className={mode === 'review' ? 'on' : ''} onClick={() => setMode('review')}>Я ревьюер</button>
          <button className={mode === 'mine' ? 'on' : ''} onClick={() => setMode('mine')}>Мои MR</button>
        </div>
        {mode === 'review' && (
          <div className="seg">
            {[[0, 'Все уровни'], [1, 'L1'], [2, 'L2']].map(([v, t]) => <button key={v} className={level === v ? 'on' : ''} onClick={() => setLevel(v)}>{t}</button>)}
          </div>
        )}
        {(
          <label className="small muted" style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
            Модель ревью
            <select value={model} onChange={(e) => pickModel(e.target.value)}>
              {REVIEW_MODELS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
            </select>
            Усилие
            <select value={effort} onChange={(e) => pickEffort(e.target.value)} title="effort: чем выше, тем больше токенов">
              {EFFORTS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
            </select>
          </label>
        )}
        {mode === 'mine' && (
          <div className="seg">
            {[['humans', 'Люди'], ['bots', 'Duo'], ['all', 'Все']].map(([v, t]) => <button key={v} className={who === v ? 'on' : ''} onClick={() => setWho(v)}>{t}</button>)}
          </div>
        )}
      </div>
      {mode === 'review' ? <ReviewQueue state={state} level={level} go={go} runsByKey={runsByKey} model={model} /> : <MyMrs board={board} who={who} go={go} runsByKey={runsByKey} />}
    </div>
  );
}

// MR, где от меня нужно ревью: не смотрела, новые коммиты, автор ответил, решено без апрува.
// «Я апрувнула» и «жду автора» без изменений — пропускаем.
const needsReview = (m) => m.state === 'opened' && !!m.review?.needsAction;

async function startReview(i, mrs, go, model) {
  try {
    const r = await api.devReview(i.key, i.summary, mrs.map((m) => mrForRunner(m, i.key, i.summary)), model, false, localStorage.getItem('reviewEffort') || '');
    go('dev', { id: r.id });
  } catch (e) { alert(e.message); }
}

function ReviewQueue({ state, level, go, runsByKey, model }) {
  if (state.error && !state.data) return <div className="err">{state.error}</div>;
  if (!state.data) return <div className="empty">Загружаю очередь ревью…</div>;
  const items = state.data.items.filter((i) => !level || i.level === level);
  return (
    <>
      {state.error && <div className="err">{state.error}</div>}
      <div className="list">
        {!items.length && <div className="empty">Нет задач, где ты ревьюер текущего уровня</div>}
        {items.map((i) => {
          const top = i.mrs.find((m) => m.review?.needsAction) || i.mrs[0];
          const [tone, text] = top ? mrStatus(top) : ['neu', 'нет открытых MR'];
          return (
            <div className="row" key={i.key} style={{ gridTemplateColumns: '180px 1fr auto' }}>
              <span><Chip tone={tone}>{text}</Chip></span>
              <div>
                <button className="link key" onClick={() => open(i.url)}>{i.key}</button> {i.summary}
                <div className="xs muted">L{i.level} · {i.assignee} · {i.status}</div>
                <div>
                  {i.mrs.map((m) => {
                    const [t2, s2] = mrStatus(m);
                    return (
                      <span key={m.id} className="xs" style={{ marginRight: 12 }}>
                        <button className="link" onClick={() => open(m.url)}>{m.ref}</button>{' '}
                        <span className={t2 === 'neu' ? 'muted' : t2}>{s2}</span>
                        {m.dependsOn && <span className="warn"> · ждёт {m.dependsOn.join(', ')}</span>}
                      </span>
                    );
                  })}
                  {!i.mrs.length && <span className="xs muted">нет открытых MR</span>}
                </div>
              </div>
              <ReviewActions i={i} run={(runsByKey[i.key] || []).find((r) => r.line === 'review')} go={go} model={model} />
            </div>
          );
        })}
      </div>
      {state.data.extra.length > 0 && (
        <>
          <div className="toolbar muted small">Я ревьюер в GitLab, но в Jira задача не на моём уровне ревью:</div>
          <div className="list">
            {state.data.extra.map((m) => (
              <div className="row" key={m.ref} style={{ gridTemplateColumns: '1fr auto' }}>
                <div>{m.ref} {m.title} <span className="xs muted">· {m.authorName}</span></div>
                <button className="small" onClick={() => open(m.url)}>Открыть ↗</button>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}

function ReviewActions({ i, run, go, model }) {
  const busy = run && ['queued', 'preparing', 'running'].includes(run.status);
  const [tone, text] = run ? RUN_STATUS[run.status] || ['neu', run.status] : [];
  const todo = i.mrs.filter(needsReview);
  const skipped = i.mrs.filter((m) => !needsReview(m)).map((m) => m.ref);
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
      {run && <FindingsAsks run={run} compact go={go} />}
      {run && <ApprovalAsks run={run} compact />}
      {run && <Chip tone={tone} onClick={() => go('dev', { id: run.id })}>ревью Claude: {text}</Chip>}
      {todo.length > 0 ? (
        <button className="small" disabled={busy}
          title={`/mr-review: ${todo.map((m) => m.ref).join(', ')}${skipped.length ? ` · пропущены (ревью не нужно): ${skipped.join(', ')}` : ''} · модель: ${model || 'по умолчанию Claude Code'} · замечания публикуются сразу`}
          onClick={() => startReview(i, todo, go, model)}>
          {busy ? 'Ревью идёт…' : `▶ Запустить ревью (${todo.length})`}
        </button>
      ) : i.mrs.length > 0 && <span className="xs muted">ревью не нужно</span>}
      <OpenAllMrsButton mrs={i.mrs} />
    </div>
  );
}

function MyMrs({ board, who, go, runsByKey = {} }) {
  if (!board) return <div className="empty">Загружаю доску…</div>;
  const rows = board.issues
    .filter((i) => i.assignedToMe)
    .map((i) => ({ i, mrs: i.mrs.filter((m) => m.mine && m.state === 'opened') }))
    .filter((r) => r.mrs.length);
  const weight = (m) => {
    const a = m.author;
    if (m.blockers.some((b) => b.code === 'conflict')) return 0;
    if (a && (a.todo.length || a.general.length || a.selfFindings?.length)) return 1;
    if (a?.botOpen.length) return 2;
    return 3;
  };
  rows.sort((x, y) => Math.min(...x.mrs.map(weight)) - Math.min(...y.mrs.map(weight)));
  return (
    <div style={{ padding: '0 14px 14px', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(460px, 1fr))', gap: 10 }}>
      {!rows.length && <div className="empty">Нет открытых MR по задачам спринта</div>}
      {rows.map(({ i, mrs }) => (
        <div key={i.key} className="mrbox" style={{ background: 'var(--surface)' }}>
          <div><button className="link key" onClick={() => go('board', { key: i.key })}>{i.key}</button> {i.summary}</div>
          <div className="xs muted" style={{ marginBottom: 6, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span>{i.status}</span>
            <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              <FixReviewButton i={i} runs={runsByKey[i.key] || []} go={go} />
              <SelfReviewButton i={i} run={(runsByKey[i.key] || []).find((r) => r.line === 'review')} go={go} />
              <OpenAllMrsButton mrs={mrs} />
            </span>
          </div>
          {mrs.map((m) => <MrBox key={m.id} m={m} i={i} go={go} showBots={who !== 'humans'} showHumans={who !== 'bots'} />)}
        </div>
      ))}
    </div>
  );
}

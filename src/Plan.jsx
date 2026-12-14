import React, { useEffect, useMemo, useState } from 'react';
import { api, Chip, Modal, ago } from './ui.jsx';

const SIZE = { S: 'маленькая', M: 'средняя', L: 'большая' };
// Пустое значение — модель по умолчанию из настроек Claude Code. Opus глубже читает код, но дольше и дороже.
const PLAN_MODELS = [
  ['sonnet', 'Sonnet — быстрее и дешевле'],
  ['', 'По умолчанию Claude Code'],
  ['opus', 'Opus — глубже, дольше'],
];

/** Окно «Анализ Open-задач»: Claude раскладывает задачи на волны, я подтверждаю запуск. */
export default function PlanModal({ onClose, settings, go }) {
  const [st, setSt] = useState({ status: 'idle' });
  const [picked, setPicked] = useState(() => new Set());
  const [lines, setLines] = useState({});
  const [note, setNote] = useState('');
  const [now, setNow] = useState(Date.now());
  const [model, setModel] = useState(() => localStorage.getItem('planModel') ?? 'sonnet');
  const [devModel, setDevModel] = useState({}); // переопределение модели разработки по задаче
  const [answers, setAnswers] = useState({}); // key → [ответы на вопросы]
  const pickModel = (m) => { localStorage.setItem('planModel', m); setModel(m); };

  useEffect(() => {
    api.planGet().then(setSt);
    const off = api.onPlan((s) => setSt((prev) => ({ ...s, open: prev.open })));
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => { off(); clearInterval(t); };
  }, []);

  // вопросы по задаче; пока не отвечены все — задачу запускать нельзя
  const questionsOf = (key) => st.plan?.tasks?.[key]?.questions || [];
  const answered = (key) => questionsOf(key).every((_, i) => (answers[key]?.[i] || '').trim());
  const ready = (key) => answered(key);

  // по умолчанию отмечена первая волна без открытых вопросов — её можно начать параллельно
  useEffect(() => {
    if (st.status === 'done' && st.plan?.waves?.length) {
      setPicked(new Set(st.plan.waves[0].tasks.filter((k) => !(st.plan.tasks?.[k]?.questions || []).length)));
    }
  }, [st.status, st.finishedAt]);

  const project = (key) => (settings?.projects || []).find((p) => p.jiraProject === key.split('-')[0]);
  const lineOf = (key) => lines[key] || project(key)?.lines?.[0] || 'hq';
  const stale = useMemo(() => {
    if (st.status !== 'done' || !st.open) return false;
    const a = [...(st.keys || [])].sort().join();
    const b = [...st.open].sort().join();
    return a !== b;
  }, [st]);

  async function analyze() {
    setNote('');
    try { setSt(await api.planAnalyze(model)); } catch (e) { setNote(e.message); }
  }
  async function start() {
    setNote('');
    const items = [...picked].filter(ready).map((key) => ({
      key, line: lineOf(key), summary: st.info?.[key]?.summary || '',
      model: devModel[key] ?? st.plan.tasks?.[key]?.model ?? '',
      answers: questionsOf(key).map((q, i) => `- Вопрос: ${q}\n  Ответ: ${(answers[key]?.[i] || '').trim()}`).join('\n'),
    }));
    try {
      const r = await api.planStart(items);
      if (r.errors.length) setNote(`Не запустилось: ${r.errors.join('; ')}`);
      if (r.started.length) { onClose(); go('dev', { id: r.started[0] }); }
    } catch (e) { setNote(e.message); }
  }
  const toggle = (key) => setPicked((s) => { const n = new Set(s); n.has(key) ? n.delete(key) : n.add(key); return n; });
  const elapsed = st.startedAt ? Math.round(((st.finishedAt || now) - st.startedAt) / 1000) : 0;

  return (
    <Modal wide onClose={onClose}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <h3 style={{ margin: 0 }}>🧩 Анализ Open-задач</h3>
        <span className="spacer" />
        {st.status === 'done' && <span className="xs faint">{ago(st.finishedAt)} · {st.model || 'модель по умолчанию'} · {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')} · ${(st.costUsd || 0).toFixed(2)}</span>}
        <button className="small" onClick={onClose}>✕</button>
      </div>
      <div className="small muted" style={{ marginBottom: 10 }}>
        Claude смотрит описания задач и код репозитория (только чтение) и раскладывает задачи на волны: в одной волне — то, что можно разрабатывать параллельно.
      </div>

      {st.status === 'running' && (
        <div className="plan-running">
          <div className="typing"><span /><span /><span /> Claude анализирует {st.keys?.length || ''} задач… {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</div>
          <div className="xs faint">Claude читает код по каждой задаче — это небыстро: на Opus 4 задачи разбирались около 13 минут, Sonnet быстрее. Окно можно закрыть — придёт уведомление.</div>
          <button className="small" style={{ marginTop: 8 }} onClick={() => api.planStop()}>Остановить</button>
        </div>
      )}

      {(st.status === 'idle' || st.status === 'failed') && (
        <div>
          {st.status === 'failed' && <div className="err" style={{ margin: '0 0 10px' }}>{st.error}</div>}
          <div className="small" style={{ marginBottom: 10 }}>
            Задач в статусе Open без MR: <b>{st.open?.length ?? '…'}</b>{st.open?.length ? ` (${st.open.join(', ')})` : ''}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span className="small muted">Модель</span>
            <select value={model} onChange={(e) => pickModel(e.target.value)}>
              {PLAN_MODELS.map(([v, t]) => <option key={v || 'def'} value={v}>{t}</option>)}
            </select>
            <button className="primary" disabled={!st.open?.length} onClick={analyze}>Запустить анализ</button>
          </div>
        </div>
      )}

      {st.status === 'done' && st.plan && (
        <>
          {stale && (
            <div className="err" style={{ margin: '0 0 10px', background: 'var(--warn-bg)', color: 'var(--warn)' }}>
              Список Open-задач изменился после анализа. <button className="link" onClick={analyze}>Проанализировать заново</button>
            </div>
          )}
          {st.plan.waves.map((w, wi) => (
            <div key={wi} className="wave">
              <div className="wave-head">
                <b>Волна {wi + 1}</b>
                <span className="xs muted">{wi === 0 ? 'можно начинать параллельно сейчас' : 'после предыдущей волны'} · {w.reason}</span>
              </div>
              {w.tasks.map((key) => {
                const t = st.plan.tasks[key] || {};
                const info = st.info?.[key] || {};
                const p = project(key);
                const qs = t.questions || [];
                const blocked = !ready(key);
                return (
                  <label key={key} className="wave-task">
                    <input type="checkbox" checked={picked.has(key) && !blocked} disabled={blocked}
                      title={blocked ? 'Сначала ответь на вопросы по задаче' : ''} onChange={() => toggle(key)} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div><span className="key">{key}</span> {info.summary}</div>
                      {t.summary && <div className="small">{t.summary}</div>}
                      <div className="xs muted">
                        {t.areas?.length ? `затронет: ${t.areas.join(', ')}` : ''}
                        {t.size ? ` · ${SIZE[t.size] || t.size}` : ''}{info.time ? ` · ${info.time}` : ''}
                      </div>
                      {t.risk && <div className="xs warn">⚠ {t.risk}</div>}
                      <div className="xs" style={{ marginTop: 3, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        {t.level && <Chip tone="neu">{t.level}</Chip>}
                        <span className="muted">модель разработки:</span>
                        <select className="small" value={devModel[key] ?? t.model ?? ''}
                          onChange={(e) => setDevModel({ ...devModel, [key]: e.target.value })}>
                          {['sonnet', 'opus', 'haiku', ''].map((m) => <option key={m || 'def'} value={m}>{m || 'по умолчанию'}{m && m === t.model ? ' (рекомендовано)' : ''}</option>)}
                        </select>
                        {t.modelReason && <span className="faint">{t.modelReason}</span>}
                      </div>
                      {qs.length > 0 && (
                        <div className="plan-questions" onClick={(e) => e.preventDefault()}>
                          <div className="xs bad" style={{ fontWeight: 600 }}>❓ Нужны ответы — без них разработка не начнётся</div>
                          {qs.map((q, i) => (
                            <div key={i} style={{ marginTop: 4 }}>
                              <div className="small">{q}</div>
                              <textarea rows="2" style={{ width: '100%' }} placeholder="Твой ответ" value={answers[key]?.[i] || ''}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) => {
                                  const arr = [...(answers[key] || [])];
                                  arr[i] = e.target.value;
                                  setAnswers({ ...answers, [key]: arr });
                                }} />
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                    {p?.lines?.length > 1 && (
                      <select value={lineOf(key)} onClick={(e) => e.stopPropagation()} onChange={(e) => setLines({ ...lines, [key]: e.target.value })}>
                        {p.lines.map((l) => <option key={l} value={l}>{l}</option>)}
                      </select>
                    )}
                  </label>
                );
              })}
            </div>
          ))}
          {st.plan.conflicts.length > 0 && (
            <div className="wave">
              <div className="wave-head"><b>Пересечения</b><span className="xs muted">эти задачи лучше не делать одновременно</span></div>
              {st.plan.conflicts.map((c, i) => <div key={i} className="small" style={{ padding: '3px 0' }}><Chip tone="warn">{c.tasks.join(' × ')}</Chip> {c.reason}</div>)}
            </div>
          )}
          {st.plan.notes && <div className="small muted" style={{ margin: '8px 0' }}>💡 {st.plan.notes}</div>}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12 }}>
            <select value={model} onChange={(e) => pickModel(e.target.value)} title="Модель для повторного анализа">
              {PLAN_MODELS.map(([v, t]) => <option key={v || 'def'} value={v}>{t}</option>)}
            </select>
            <button onClick={analyze}>Проанализировать заново</button>
            <span className="spacer" />
            <button className="primary" disabled={![...picked].filter(ready).length} onClick={start}>Подтвердить и запустить разработку ({[...picked].filter(ready).length})</button>
          </div>
        </>
      )}
      {note && <div className="err" style={{ margin: '10px 0 0' }}>{note}</div>}
    </Modal>
  );
}

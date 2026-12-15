import React, { useEffect, useState } from 'react';
import { api, Chip } from './ui.jsx';

const KINDS = [
  ['research', 'Claude AI Research'],
  ['review', 'Claude AI Code review'],
  ['development', 'Claude AI Development'],
  ['testing', 'Claude AI Testing'],
];
const label = (k) => KINDS.find(([v]) => v === k)?.[1] || k;
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} ч ${m % 60 ? `${m % 60} мин` : ''}`.trim() : `${m} мин`);

/**
 * Время Claude в карточке задачи: несписанное по этой задаче (по видам работы) и ручная запись.
 * Всё уходит в Tempo с типом «Claude AI …» — не в обычный ворклог Jira.
 * agentSeconds — общее время агента по задаче (подсказка для ручной записи, если учёта по видам ещё не было).
 */
export function ClaudeTimeBox({ issueKey, agentSeconds = 0 }) {
  const [data, setData] = useState(null);
  const [mins, setMins] = useState({}); // id → минуты (правка)
  const [open, setOpen] = useState(false);
  const [manual, setManual] = useState({ activity: 'development', minutes: '', date: today(), description: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  useEffect(() => {
    api.timeList().then(setData);
    return api.onTime(setData);
  }, []);
  useEffect(() => { setMins({}); setOpen(false); setMsg(null); }, [issueKey]);
  if (!data) return null;

  const pending = data.pending.filter((p) => p.key === issueKey && p.ms >= 30000);
  const logged = data.logged.filter((l) => l.key === issueKey);
  const minOf = (p) => mins[p.id] ?? String(Math.round(p.ms / 60000));

  async function send(items) {
    setBusy(true); setMsg(null);
    try {
      const r = await api.timeLog(items);
      setData(r.list);
      setMsg({ ok: r.done, err: r.errors });
      return r;
    } catch (e) { setMsg({ ok: [], err: [e.message] }); return null; } finally { setBusy(false); }
  }

  function toggleManual() {
    // учёта по видам по этой задаче ещё не было — подсказать общее время агента
    if (!open && !pending.length && !logged.length && agentSeconds >= 60 && !manual.minutes) {
      setManual((m) => ({ ...m, minutes: String(Math.round(agentSeconds / 60)) }));
    }
    setOpen(!open);
  }

  return (
    <div className="claudetime">
      <div className="small" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <b>Время Claude → Tempo</b>
        <span className="spacer" style={{ flex: 1 }} />
        <button className="small" onClick={toggleManual}>{open ? 'Скрыть' : '+ вручную'}</button>
      </div>
      {pending.length > 0 ? (
        <>
          {pending.map((p) => (
            <div key={p.id} className="ctrow small">
              <span className="muted">{p.date}</span>
              <span style={{ flex: 1 }}>{label(p.activity)}</span>
              <input type="number" min="1" style={{ width: 64 }} value={minOf(p)} onChange={(e) => setMins({ ...mins, [p.id]: e.target.value })} />
              <span className="muted">мин</span>
            </div>
          ))}
          <button className="small primary" style={{ marginTop: 6 }} disabled={busy} onClick={async () => {
            await send(pending.filter((p) => Number(minOf(p)) >= 1).map((p) => ({
              pendingId: p.id, key: p.key, date: p.date, activity: p.activity, minutes: Number(minOf(p)), description: `${label(p.activity)} (ThreadWork)`,
            })));
            setMins({});
          }}>{busy ? 'Списываю…' : `Списать в Tempo (${pending.reduce((n, p) => n + (Number(minOf(p)) || 0), 0)} мин)`}</button>
        </>
      ) : <div className="xs muted">Несписанного времени Claude по задаче нет{logged.length ? ` · уже списано ${Math.round(logged.reduce((n, l) => n + l.seconds, 0) / 60)} мин` : ''}</div>}

      {open && (
        <div className="manualrow" style={{ marginTop: 8 }}>
          <select value={manual.activity} onChange={(e) => setManual({ ...manual, activity: e.target.value })}>
            {KINDS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select>
          <input type="number" min="1" placeholder="мин" style={{ width: 70 }} value={manual.minutes} onChange={(e) => setManual({ ...manual, minutes: e.target.value })} />
          <input type="date" value={manual.date} onChange={(e) => setManual({ ...manual, date: e.target.value })} />
          <input placeholder="комментарий" style={{ flex: 1, minWidth: 120 }} value={manual.description} onChange={(e) => setManual({ ...manual, description: e.target.value })} />
          <button className="small" disabled={busy || !(Number(manual.minutes) >= 1)} onClick={async () => {
            const r = await send([{ ...manual, key: issueKey, minutes: Number(manual.minutes), description: manual.description || `${label(manual.activity)} (ThreadWork)` }]);
            if (r?.done.length) setManual((m) => ({ ...m, minutes: '', description: '' }));
          }}>Сохранить вручную</button>
        </div>
      )}
      {msg && (
        <div className="xs" style={{ marginTop: 4 }}>
          {msg.ok.length > 0 && <span className="ok">Списано в Tempo: {msg.ok.join(', ')}</span>}
          {msg.err.map((e) => <div key={e} className="bad">{e}</div>)}
        </div>
      )}
    </div>
  );
}

export default function Time({ go }) {
  const [data, setData] = useState(null);
  const [edits, setEdits] = useState({}); // id → { on, minutes, description }
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [manual, setManual] = useState({ key: '', activity: 'development', minutes: '', date: today(), description: '' });

  useEffect(() => {
    api.timeList().then(setData);
    return api.onTime(setData);
  }, []);

  if (!data) return <div className="empty">Загружаю…</div>;

  // значение строки: правка человека поверх накопленного (минуты округляются вверх только с 30 секунд)
  const row = (p) => {
    const auto = Math.round(p.ms / 60000);
    const e = edits[p.id] || {};
    return {
      on: e.on ?? auto >= 1,
      minutes: e.minutes ?? String(auto),
      description: e.description ?? `${label(p.activity)} (ThreadWork)`,
      auto,
    };
  };
  const edit = (id, patch) => setEdits((x) => ({ ...x, [id]: { ...x[id], ...patch } }));
  const chosen = data.pending.filter((p) => row(p).on);
  const totalMin = chosen.reduce((n, p) => n + (Number(row(p).minutes) || 0), 0);

  async function send(items) {
    setBusy(true); setMsg(null);
    try {
      const r = await api.timeLog(items);
      setData(r.list);
      setMsg({ ok: r.done, err: r.errors });
      return r;
    } catch (e) { setMsg({ ok: [], err: [e.message] }); return null; } finally { setBusy(false); }
  }

  async function logChosen() {
    await send(chosen.map((p) => {
      const v = row(p);
      return { pendingId: p.id, key: p.key, date: p.date, activity: p.activity, minutes: Number(v.minutes), description: v.description };
    }));
    setEdits({});
  }

  async function saveManual() {
    const r = await send([{ ...manual, key: manual.key.trim().toUpperCase(), minutes: Number(manual.minutes) }]);
    if (r?.done.length) setManual((m) => ({ ...m, minutes: '', description: '' }));
  }

  async function drop(p) {
    setData(await api.timeRemove([p.id]));
  }

  return (
    <div className="scroll">
      <div className="timepage">
        <h3>Время Claude к списанию в Tempo</h3>
        <p className="small muted">Копится само по фактическому времени запусков: ревью → Code review, разработка → Development, команды с тестами → Testing, новая задача до первой правки кода и анализ Open-задач → Research. В Tempo уходит только по кнопке; минуты можно поправить.</p>

        {msg && (
          <div className="small" style={{ margin: '8px 0' }}>
            {msg.ok.length > 0 && <div className="c-ok">Списано: {msg.ok.join(', ')}</div>}
            {msg.err.map((e) => <div key={e} className="err">{e}</div>)}
          </div>
        )}

        {!data.pending.length ? <div className="empty">Несписанного времени нет</div> : (
          <table className="timetable">
            <thead><tr><th /><th>Задача</th><th>Дата</th><th>Вид работы</th><th>Минуты</th><th>Комментарий</th><th /></tr></thead>
            <tbody>
              {data.pending.map((p) => {
                const v = row(p);
                return (
                  <tr key={p.id} className={v.on ? '' : 'off'}>
                    <td><input type="checkbox" checked={v.on} onChange={(e) => edit(p.id, { on: e.target.checked })} /></td>
                    <td><Chip tone="acc" onClick={() => go('board', { key: p.key })}>{p.key}</Chip></td>
                    <td className="small">{p.date}</td>
                    <td className="small">{label(p.activity)}</td>
                    <td>
                      <input type="number" min="1" style={{ width: 70 }} value={v.minutes} onChange={(e) => edit(p.id, { minutes: e.target.value })} />
                      {String(v.auto) !== String(v.minutes) && <div className="xs muted">по факту {v.auto} мин</div>}
                    </td>
                    <td><input style={{ width: '100%' }} value={v.description} onChange={(e) => edit(p.id, { description: e.target.value })} /></td>
                    <td><button className="small" title="Убрать без списания" onClick={() => drop(p)}>✕</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {data.pending.length > 0 && (
          <div style={{ marginTop: 10, display: 'flex', gap: 10, alignItems: 'center' }}>
            <button className="primary" disabled={busy || !chosen.length} onClick={logChosen}>
              {busy ? 'Списываю…' : `Списать в Tempo (${chosen.length}, ${fmtMin(totalMin)})`}
            </button>
          </div>
        )}

        <h4 style={{ marginTop: 28 }}>Добавить вручную</h4>
        <div className="manualrow">
          <input placeholder="NHQ-1234" style={{ width: 110 }} value={manual.key} onChange={(e) => setManual({ ...manual, key: e.target.value })} />
          <select value={manual.activity} onChange={(e) => setManual({ ...manual, activity: e.target.value })}>
            {KINDS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select>
          <input type="number" min="1" placeholder="мин" style={{ width: 80 }} value={manual.minutes} onChange={(e) => setManual({ ...manual, minutes: e.target.value })} />
          <input type="date" value={manual.date} onChange={(e) => setManual({ ...manual, date: e.target.value })} />
          <input placeholder="комментарий" style={{ flex: 1, minWidth: 160 }} value={manual.description} onChange={(e) => setManual({ ...manual, description: e.target.value })} />
          <button disabled={busy || !manual.key.trim() || !(Number(manual.minutes) >= 1)} onClick={saveManual}>Сохранить вручную</button>
        </div>

        {data.logged.length > 0 && (
          <>
            <h4 style={{ marginTop: 28 }}>Уже списано</h4>
            <table className="timetable">
              <tbody>
                {data.logged.slice(0, 40).map((l, i) => (
                  <tr key={i}>
                    <td><Chip tone="acc" onClick={() => go('board', { key: l.key })}>{l.key}</Chip></td>
                    <td className="small">{l.date}</td>
                    <td className="small">{label(l.activity)}</td>
                    <td className="small">{fmtMin(Math.round(l.seconds / 60))}</td>
                    <td className="small muted">{l.manual ? 'вручную' : 'по факту'}{l.description ? ` · ${l.description}` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );
}

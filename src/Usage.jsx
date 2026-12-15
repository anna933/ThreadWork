import React, { useEffect, useState } from 'react';
import { api, Modal, ago } from './ui.jsx';

const tone = (used) => (used >= 90 ? 'bad' : used >= 70 ? 'warn' : 'ok');

function Meter({ used, wide }) {
  return (
    <span className={`meter ${wide ? 'wide' : ''}`}>
      <i className={tone(used)} style={{ width: `${Math.max(2, used)}%` }} />
    </span>
  );
}

const kTok = (n) => (n >= 1000000 ? `${(n / 1000000).toFixed(n % 1000000 ? 1 : 0)}M` : `${Math.round(n / 1000)}k`);

/** Полоска над полем ввода чата: заполнение контекста этой сессии и лимиты Claude (сессия, неделя). */
export function LimitsBar({ context }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    api.usage(false).then(setData).catch(() => {});
    return api.onUsage((r) => { if (r.ok) setData(r.data); });
  }, []);
  const limits = data?.limits || [];
  const session = limits.find((l) => l.key === 'session');
  const week = limits.find((l) => l.key === 'week');
  const ctx = context?.tokens ? context : null;
  return (
    <div className="limitsbar">
      <span className="usage-item" title={ctx ? `${ctx.tokens.toLocaleString('ru')} из ${ctx.window.toLocaleString('ru')} токенов${ctx.model ? ` · ${ctx.model}` : ''}` : 'Появится после первого ответа Claude в этой сессии'}>
        <span className="faint">Контекст</span>{' '}
        {ctx ? <><b className={tone(ctx.pct)}>{ctx.pct}%</b><Meter used={ctx.pct} /><span className="faint xs">{kTok(ctx.tokens)} / {kTok(ctx.window)}</span></> : <span className="faint">—</span>}
      </span>
      {session && <span className="usage-item" title={session.resets ? `сброс: ${session.resets}` : ''}><span className="faint">Сессия</span> <b className={tone(session.used)}>{session.used}%</b><Meter used={session.used} /></span>}
      {week && <span className="usage-item" title={week.resets ? `сброс: ${week.resets}` : ''}><span className="faint">Неделя</span> <b className={tone(week.used)}>{week.used}%</b><Meter used={week.used} /></span>}
      {ctx && ctx.pct >= 80 && <span className="xs warn">контекст почти заполнен — Claude скоро сожмёт историю; для нового этапа лучше новая сессия</span>}
    </div>
  );
}

/** Лимиты Claude в шапке: сессия и неделя; по клику — подробности. */
export default function UsageWidget({ open, setOpen }) {
  const [state, setState] = useState({ loading: true });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.usage(false).then((d) => setState({ data: d })).catch((e) => setState({ error: e.message }));
    return api.onUsage((r) => setState((prev) => (r.ok ? { data: r.data } : { ...prev, error: r.error })));
  }, []);

  async function refresh() {
    setBusy(true);
    try { setState({ data: await api.usage(true) }); } catch (e) { setState((p) => ({ ...p, error: e.message })); } finally { setBusy(false); }
  }

  const limits = state.data?.limits || [];
  const session = limits.find((l) => l.key === 'session');
  const week = limits.find((l) => l.key === 'week');

  return (
    <>
      <button className="usage-btn" onClick={() => setOpen(true)} title="Лимиты Claude — подробнее">
        {state.loading && !state.data ? <span className="faint small">Claude…</span>
          : !limits.length ? <span className="faint small">Лимиты Claude: нет данных</span>
          : (
            <>
              {session && <span className="usage-item"><span className="faint">Сессия</span> <b className={tone(session.used)}>{session.used}%</b><Meter used={session.used} /></span>}
              {week && <span className="usage-item"><span className="faint">Неделя</span> <b className={tone(week.used)}>{week.used}%</b><Meter used={week.used} /></span>}
            </>
          )}
      </button>
      {open && (
        <Modal onClose={() => setOpen(false)}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>Лимиты Claude</h3>
            <span className="spacer" />
            <span className="xs faint">{state.data ? `обновлено ${ago(state.data.checkedAt)}` : ''}</span>
            <button className="small" disabled={busy} onClick={refresh}>{busy ? 'Обновляю…' : 'Обновить'}</button>
          </div>
          {state.error && <div className="err" style={{ margin: '0 0 10px' }}>{state.error}</div>}
          {limits.map((l) => (
            <div key={l.key} className="usage-row">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                <b>{l.label}</b>
                <span><b className={tone(l.used)}>{l.used}%</b> <span className="muted">использовано · осталось {l.left}%</span></span>
              </div>
              <Meter used={l.used} wide />
              {l.resets && <div className="xs faint">сброс: {l.resets}</div>}
            </div>
          ))}
          {state.data?.details && (
            <details style={{ marginTop: 10 }}>
              <summary className="small muted" style={{ cursor: 'pointer' }}>На что уходит лимит (по сессиям на этом компьютере)</summary>
              <pre className="usage-details">{state.data.details}</pre>
            </details>
          )}
          <div className="xs faint" style={{ marginTop: 10 }}>Данные — команда /usage Claude Code. Обновляются раз в 5 минут и после каждого запуска агента; при 90% сессии придёт уведомление.</div>
        </Modal>
      )}
    </>
  );
}

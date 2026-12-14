import React, { useEffect, useState } from 'react';
import { api, ago, renderMd } from './ui.jsx';

const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const label = (date) => {
  const [y, m, d] = date.split('-').map(Number);
  return `${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${String(d).padStart(2, '0')}.${String(m).padStart(2, '0')}`;
};

export default function Daily({ state, settings }) {
  const reports = state.data || [];
  const [sel, setSel] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const report = reports.find((r) => r.date === sel) || reports[0];
  useEffect(() => { if (reports[0] && !reports.some((r) => r.date === sel)) setSel(reports[0].date); }, [reports]);

  async function run() {
    setBusy(true); setNote('');
    try { await api.dailyRun(); } catch (e) { setNote(e.message); } finally { setBusy(false); }
  }
  async function copy() {
    await api.copy(report.markdown);
    setNote('Скопировано');
    setTimeout(() => setNote(''), 2000);
  }

  const d = settings?.daily || {};
  const working = busy || state.busy;
  return (
    <>
      <div className="runs">
        <div style={{ padding: 12, borderBottom: '1px solid var(--border)' }}>
          <button className="primary" disabled={working} onClick={run}>{working ? 'Собираю…' : 'Собрать сейчас'}</button>
          <div className="xs muted" style={{ marginTop: 6 }}>
            {d.enabled === false ? 'Автосбор выключен в настройках' : `Сам соберётся по ${d.weekdaysOnly === false ? 'всем дням' : 'будням'} в ${d.time || '07:00'} ${(d.timezone || 'Etc/GMT+5') === 'Etc/GMT+5' ? 'EST (UTC−5)' : d.timezone === 'America/New_York' ? 'по восточному времени (EST/EDT)' : d.timezone}`}
          </div>
        </div>
        {!reports.length && <div className="empty">Отчётов пока нет</div>}
        {reports.map((r) => (
          <div key={r.date} className={`run ${report?.date === r.date ? 'sel' : ''}`} onClick={() => setSel(r.date)}>
            <b>{label(r.date)}</b> <span className="xs muted">{r.manual ? 'вручную' : 'автоматически'} · {ago(r.createdAt)}</span>
          </div>
        ))}
      </div>
      <div className="rundetail">
        {state.error && <div className="err">{state.error}</div>}
        {report ? (
          <>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '10px 14px', borderBottom: '1px solid var(--border)', background: 'var(--surface)' }}>
              <button onClick={copy}>Копировать</button>
              <span className="small ok">{note}</span>
            </div>
            <div className="scroll"><div className="summary daily">{renderMd(report.markdown)}</div></div>
          </>
        ) : <div className="empty">Нажми «Собрать сейчас», чтобы получить отчёт за период с прошлого рабочего дня 7:00</div>}
      </div>
    </>
  );
}

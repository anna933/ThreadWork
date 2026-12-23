import React, { useEffect, useState } from 'react';
import { api, Chip } from './ui.jsx';
import { minutesUp, planDayFill, overEstimateMin, periodRange, shiftPeriod, fmtHM } from './timemath.mjs';

// виды работы Claude; остальные значения атрибута Tempo («attr:<значение>») приходят из Tempo — useKinds
const CLAUDE_KINDS = [
  { activity: 'research', label: 'Claude AI Research' },
  { activity: 'review', label: 'Claude AI Code review' },
  { activity: 'development', label: 'Claude AI Development' },
  { activity: 'testing', label: 'Claude AI Testing' },
];
let kindsCache = null;
const label = (k, saved) => (k === 'fill' ? 'Добивка до нормы'
  : (kindsCache || CLAUDE_KINDS).find((x) => x.activity === k)?.label || saved || (String(k).startsWith('attr:') ? String(k).slice(5) : k));

/** Все виды работы для ручного списания: Claude AI и остальные значения атрибута Tempo (без Tempo — только Claude). */
function useKinds() {
  const [kinds, setKinds] = useState(kindsCache || CLAUDE_KINDS);
  useEffect(() => {
    api.timeKinds?.().then((l) => { if (l?.length) { kindsCache = l; setKinds(l); } }).catch(() => {});
  }, []);
  return kinds;
}

function KindSelect({ value, onChange }) {
  const kinds = useKinds();
  const claude = kinds.filter((k) => !k.activity.startsWith('attr:'));
  const other = kinds.filter((k) => k.activity.startsWith('attr:'));
  const opt = (k) => <option key={k.activity} value={k.activity}>{k.label}</option>;
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {other.length ? <><optgroup label="Claude AI">{claude.map(opt)}</optgroup><optgroup label="Другие виды работы">{other.map(opt)}</optgroup></> : claude.map(opt)}
    </select>
  );
}
/**
 * Вид работы для моего времени (строка «Залогировать» в карточке): значения атрибута Tempo кроме «Claude AI …».
 * Пусто — Tempo не настроен или других видов нет: тогда ворклог уходит в Jira без вида. Выбор запоминается;
 * remember={false} — разовый выбор (строка добивки): не запоминается и сам значение не подставляет.
 */
export function MyKindSelect({ value, onChange, remember = true }) {
  const mine = useKinds().filter((k) => k.activity.startsWith('attr:'));
  useEffect(() => {
    if (remember && mine.length && !mine.some((k) => k.activity === value)) {
      const saved = localStorage.getItem('myWorkKind');
      onChange((mine.find((k) => k.activity === saved) || mine[0]).activity);
    }
  }, [mine.length, value]);
  if (!mine.length) return null;
  return (
    <select title="Вид работы в Tempo" value={value} onChange={(e) => { if (remember) localStorage.setItem('myWorkKind', e.target.value); onChange(e.target.value); }}>
      {mine.map((k) => <option key={k.activity} value={k.activity}>{k.label}</option>)}
    </select>
  );
}
export const kindLabel = (k) => label(k);
const isClaudeKind = (k) => CLAUDE_KINDS.some((x) => x.activity === k);
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} ч ${m % 60 ? `${m % 60} мин` : ''}`.trim() : `${m} мин`);

/**
 * Время Claude в карточке задачи: несписанное по этой задаче (по видам работы) и ручная запись.
 * Всё уходит в Tempo с видом работы «Claude AI …» (вручную — любой вид из атрибута Tempo), не в обычный ворклог Jira.
 * agentSeconds — общее время агента по задаче (подсказка для ручной записи, если учёта по видам ещё не было).
 */
/** Задачи, по которым агент сейчас работает: их время ещё допишется — не списываем по умолчанию. */
function useBusyKeys() {
  const [runs, setRuns] = useState([]);
  useEffect(() => {
    api.devList().then(setRuns).catch(() => {});
    const off1 = api.onDevUpdate((r) => setRuns((l) => [r, ...l.filter((x) => x.id !== r.id)]));
    const off2 = api.onDevRemoved((id) => setRuns((l) => l.filter((x) => x.id !== id)));
    return () => { off1?.(); off2?.(); };
  }, []);
  return new Set(runs.filter((r) => ['running', 'preparing', 'queued'].includes(r.status)).map((r) => r.key));
}

export function ClaudeTimeBox({ issueKey, agentSeconds = 0 }) {
  const busyKeys = useBusyKeys();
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
  // «уже списано» — только время Claude; моё время с другим видом работы сюда не входит
  const logged = data.logged.filter((l) => l.key === issueKey && isClaudeKind(l.activity));
  const minOf = (p) => mins[p.id] ?? String(minutesUp(p.ms));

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
      setManual((m) => ({ ...m, minutes: String(minutesUp(agentSeconds * 1000)) }));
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
              pendingId: p.id, pendingMs: p.ms, key: p.key, date: p.date, activity: p.activity, minutes: Number(minOf(p)), description: `${label(p.activity)} (ThreadWork)`,
            })));
            setMins({});
          }}>{busy ? 'Списываю…' : `Списать в Tempo (${pending.reduce((n, p) => n + (Number(minOf(p)) || 0), 0)} мин)`}</button>
          {busyKeys.has(issueKey) && <div className="xs warn">агент по задаче ещё работает — время допишется, когда он закончит; лучше списать после</div>}
        </>
      ) : <div className="xs muted">Несписанного времени Claude по задаче нет{logged.length ? ` · уже списано ${Math.round(logged.reduce((n, l) => n + l.seconds, 0) / 60)} мин` : ''}</div>}

      {open && (
        <div className="manualrow" style={{ marginTop: 8 }}>
          <KindSelect value={manual.activity} onChange={(activity) => setManual({ ...manual, activity })} />
          <input type="number" min="1" placeholder="мин" style={{ width: 70 }} value={manual.minutes} onChange={(e) => setManual({ ...manual, minutes: e.target.value })} />
          <input type="date" value={manual.date} onChange={(e) => setManual({ ...manual, date: e.target.value })} />
          <input placeholder="комментарий" style={{ flex: 1, minWidth: 120 }} value={manual.description} onChange={(e) => setManual({ ...manual, description: e.target.value })} />
          <button className="small" disabled={busy || !(Number(manual.minutes) >= 1)} onClick={async () => {
            const r = await send([{ ...manual, activityLabel: label(manual.activity), key: issueKey, minutes: Number(manual.minutes), description: manual.description || `${label(manual.activity)} (ThreadWork)` }]);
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

/**
 * День до нормы: норма по графику Tempo, что уже в Tempo за день, время Claude этого дня (отмеченное)
 * и добивка недостающего обычными записями (без атрибута Claude) на мои задачи дня — в пределах их оценки.
 */
function DayFill({ pending, row, pendingMin, send, busy, go, initialDate }) {
  const [date, setDate] = useState(initialDate || today());
  useEffect(() => { if (initialDate) setDate(initialDate); }, [initialDate]);
  const [loaded, setInfo] = useState(null);
  const info = loaded?.date === date ? loaded : null; // дату сменили, пока шёл расчёт, — ответ за старый день не показываем
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [edits, setEdits] = useState({}); // key → { on, minutes, kind }
  // вид работы добивки: значение атрибута Tempo кроме «Claude AI …» (общий выбор с «Залогировать» в карточке); пусто — запись без вида.
  // Это вид для всех строк; в строке можно выбрать свой (edits[key].kind), новый общий выбор свои сбрасывает
  const [fillKind, setFillKind] = useState(() => localStorage.getItem('myWorkKind') || '');
  const hasKinds = useKinds().some((k) => k.activity.startsWith('attr:'));
  const setAllKinds = (k) => { setFillKind(k); setEdits((x) => Object.fromEntries(Object.entries(x).map(([key, v]) => [key, { ...v, kind: '' }]))); };

  const dayRows = pending.filter((p) => p.date === date);
  const rowsMin = {};
  for (const p of dayRows) if (row(p).on) rowsMin[p.key] = (rowsMin[p.key] || 0) + (Number(row(p).minutes) || 0);
  const keys = [...new Set(dayRows.map((p) => p.key))].join(',');

  async function load() {
    setLoading(true); setErr('');
    try { setInfo(await api.timeDay(date, keys ? keys.split(',') : [])); setEdits({}); }
    catch (e) { setErr(e.message); setInfo(null); } finally { setLoading(false); }
  }
  useEffect(() => { setInfo(null); setEdits({}); setErr(''); }, [date]);

  const plan = info && planDayFill({ normMin: info.normMin, loggedMin: info.loggedMin, rowsMin, pendingMin, tasks: info.tasks, serviceKey: info.serviceKey });
  const fillRow = (f) => ({ on: edits[f.key]?.on ?? true, minutes: edits[f.key]?.minutes ?? String(f.minutes), kind: edits[f.key]?.kind || '' });
  const rowKind = (f) => fillRow(f).kind || fillKind;
  const fills = plan ? plan.fill.filter((f) => fillRow(f).on && Number(fillRow(f).minutes) >= 1) : [];
  const fillMin = fills.reduce((n, f) => n + Number(fillRow(f).minutes), 0);
  const claudeChosen = dayRows.filter((p) => row(p).on);
  const claudeMin = claudeChosen.reduce((n, p) => n + (Number(row(p).minutes) || 0), 0);

  async function logDay() {
    const items = [
      ...claudeChosen.map((p) => { const v = row(p); return { pendingId: p.id, pendingMs: p.ms, key: p.key, date: p.date, activity: p.activity, minutes: Number(v.minutes), description: v.description }; }),
      ...fills.map((f) => ({ key: f.key, date, activity: rowKind(f) || 'fill', activityLabel: rowKind(f) ? kindLabel(rowKind(f)) : '', minutes: Number(fillRow(f).minutes), description: f.service ? 'Служебное время (ThreadWork)' : 'Работа по задаче (ThreadWork)' })),
    ];
    const r = await send(items);
    if (r) await load();
  }

  return (
    <div className="dayfill">
      <h4 style={{ margin: '0 0 6px' }}>День до нормы</h4>
      <div className="manualrow small">
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        {date === today() && <span className="muted">сегодня</span>}
        <button className="small" disabled={loading || !date} onClick={load}>{loading ? 'Считаю…' : info ? 'Пересчитать' : 'Рассчитать'}</button>
        <span className="xs muted">недостающее до нормы — записями выбранного в строке вида работы (не «Claude AI …») на мои задачи этого дня, не больше оставшейся оценки</span>
      </div>
      {err && <div className="err">{err}</div>}
      {plan && (
        <>
          <div className="small" style={{ marginTop: 8 }}>
            {info.normMin === 0
              ? <span className="muted">По графику Tempo это нерабочий день{info.dayType ? ` (${info.dayType})` : ''} — добивать нечего.</span>
              : <>
                Норма <b>{fmtMin(info.normMin)}</b> <span className="muted">({info.normSource === 'tempo' ? 'график Tempo' : 'из настроек — график Tempo недоступен'})</span>
                {' · '}уже в Tempo {fmtMin(plan.logged)}
                {' · '}Claude к списанию {fmtMin(plan.claude)}
                {' · '}{plan.over > 0 ? <span className="warn">сверх нормы на {fmtMin(plan.over)}</span> : plan.need > 0 ? <b>не хватает {fmtMin(plan.need)}</b> : <span className="ok">ровно норма</span>}
              </>}
          </div>
          {plan.fill.length > 0 && (
            <table className="timetable">
              <thead><tr><th /><th>Задача</th><th>Добивка, мин</th>{hasKinds && <th>Вид работы</th>}<th>Запас оценки</th></tr></thead>
              <tbody>
                {plan.fill.map((f) => {
                  const v = fillRow(f);
                  return (
                    <tr key={f.key} className={v.on ? '' : 'off'}>
                      <td><input type="checkbox" checked={v.on} onChange={(e) => setEdits((x) => ({ ...x, [f.key]: { ...v, on: e.target.checked } }))} /></td>
                      <td><Chip tone="acc" onClick={() => go('board', { key: f.key })}>{f.key}</Chip>{f.service && <span className="xs muted"> служебная</span>}{info.tasks[f.key]?.summary && <div className="xs muted">{info.tasks[f.key].summary}</div>}</td>
                      <td>
                        <input type="number" min="0" style={{ width: 70 }} value={v.minutes} onChange={(e) => setEdits((x) => ({ ...x, [f.key]: { ...v, minutes: e.target.value } }))} />
                        {f.room != null && Number(v.minutes) > f.room && <div className="xs bad">больше запаса оценки</div>}
                      </td>
                      {hasKinds && <td><MyKindSelect remember={false} value={rowKind(f)} onChange={(kind) => setEdits((x) => ({ ...x, [f.key]: { ...v, kind } }))} /></td>}
                      <td className="small">{f.room == null ? <span className="muted">без проверки оценки</span> : <>{fmtMin(f.room)} → останется {fmtMin(Math.max(0, f.room - (Number(v.minutes) || 0)))}</>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {plan.short > 0 && <div className="small warn" style={{ marginTop: 6 }}>Не хватает ещё {fmtMin(plan.short)} — у задач дня кончилась оценка. Укажи служебную задачу в Настройках → Tempo, чтобы относить остаток туда, или оставь день неполным.</div>}
          {plan.skipped.length > 0 && <div className="xs muted" style={{ marginTop: 4 }}>Не добиваются: {plan.skipped.map((s) => `${s.key} (${s.reason})`).join(', ')}</div>}
          {(claudeChosen.length > 0 || fills.length > 0) && (
            <div className="manualrow small" style={{ marginTop: 10 }}>
              {plan.fill.length > 0 && <>{hasKinds && <span>Вид работы для всех строк:</span>}<MyKindSelect value={fillKind} onChange={setAllKinds} /></>}
              <button className="primary" disabled={busy || loading} onClick={logDay}>
                {busy ? 'Списываю…' : `Списать день в Tempo: Claude ${fmtMin(claudeMin)} + добивка ${fmtMin(fillMin)}`}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Табель как в Tempo: мои записи за неделю или месяц — задачи по строкам, дни по столбцам;
 * внизу итог дня, норма по графику Tempo и сколько не затрекано (по прошедшим дням и сегодня).
 */
const WD = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
function Timesheet({ go, onFill }) {
  const [kind, setKind] = useState(() => localStorage.getItem('timesheetKind') || 'week');
  const [view, setView] = useState(() => localStorage.getItem('timesheetView') || 'list');
  useEffect(() => { localStorage.setItem('timesheetView', view); }, [view]);
  const [anchor, setAnchor] = useState(today());
  const [sheet, setSheet] = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const { from, to } = periodRange(kind, anchor);

  async function load() {
    setLoading(true); setErr('');
    try { setSheet(await api.timeSheet(from, to)); } catch (e) { setErr(e.message); setSheet(null); } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, [from, to]);
  useEffect(() => { localStorage.setItem('timesheetKind', kind); }, [kind]);

  const cur = periodRange(kind, today());
  const title = kind === 'month'
    ? new Date(from + 'T00:00:00').toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })
    : `${from.slice(8)}.${from.slice(5, 7)} – ${to.slice(8)}.${to.slice(5, 7)}.${to.slice(0, 4)}`;
  const s = sheet && sheet.from === from && sheet.to === to ? sheet : null;
  const dayCls = (d) => ['tsday', d.normMin === 0 ? 'free' : '', d.today ? 'now' : ''].filter(Boolean).join(' ');

  return (
    <div>
      <div className="manualrow small">
        <div className="seg">
          <button className={kind === 'week' ? 'on' : ''} onClick={() => setKind('week')}>Неделя</button>
          <button className={kind === 'month' ? 'on' : ''} onClick={() => setKind('month')}>Месяц</button>
        </div>
        <div className="seg">
          <button className={view === 'list' ? 'on' : ''} onClick={() => setView('list')} title="Колонки по дням, в них карточки записей — как «Список» в Tempo">Список</button>
          <button className={view === 'table' ? 'on' : ''} onClick={() => setView('table')} title="Задачи × дни — как «Табель» в Tempo">Таблица</button>
        </div>
        <button className="small" onClick={() => setAnchor(shiftPeriod(kind, anchor, -1))} title="Предыдущий период">←</button>
        <b style={{ minWidth: 150, textAlign: 'center' }}>{title}</b>
        <button className="small" onClick={() => setAnchor(shiftPeriod(kind, anchor, 1))} title="Следующий период">→</button>
        {(cur.from !== from) && <button className="small" onClick={() => setAnchor(today())}>Сегодня</button>}
        <button className="small" disabled={loading} onClick={load}>{loading ? 'Загружаю…' : 'Обновить'}</button>
      </div>
      {err && <div className="err">{err}</div>}
      {s && (
        <>
          <div className="small" style={{ margin: '10px 0 4px' }}>
            Списано <b>{fmtMin(s.totals.loggedMin)}</b> из нормы {fmtMin(s.totals.normToDateMin)} по сегодня
            {s.totals.normMin !== s.totals.normToDateMin && <span className="muted"> (за весь период {fmtMin(s.totals.normMin)})</span>}
            {' · '}{s.totals.missingMin > 0
              ? <span className="bad">не затрекано {fmtMin(s.totals.missingMin)} в {s.totals.missingDays} {s.totals.missingDays === 1 ? 'дне' : 'днях'}</span>
              : <span className="ok">недобора нет</span>}
            {s.normSource !== 'tempo' && <span className="xs muted"> · норма из настроек — график Tempo недоступен</span>}
          </div>
          {view === 'list' && <TsList days={s.days} go={go} onFill={onFill} />}
          {view === 'table' && <div className="tswrap">
            <table className="timetable timesheet">
              <thead>
                <tr>
                  <th className="tskey">Задача</th>
                  {s.days.map((d) => (
                    <th key={d.date} className={dayCls(d)} title={d.type ? `${d.date} · ${d.type}` : d.date}>
                      <div>{WD[d.weekday]}</div><div className="tsdate">{Number(d.date.slice(8))}</div>
                    </th>
                  ))}
                  <th className="tsnum">Итого</th>
                </tr>
              </thead>
              <tbody>
                {!s.rows.length && <tr><td colSpan={s.days.length + 2} className="muted small">За период записей в Tempo нет</td></tr>}
                {s.rows.map((r) => (
                  <tr key={r.key}>
                    <td className="tskey">
                      {r.key.startsWith('#') ? <span className="muted">{r.key}</span> : <Chip tone="acc" onClick={() => go('board', { key: r.key })}>{r.key}</Chip>}
                      {r.claudeMin > 0 && <span className="xs muted" title="Из них с видом работы «Claude AI …»"> Claude {fmtHM(r.claudeMin)}</span>}
                      {r.summary && <div className="xs muted tssum" title={r.summary}>{r.summary}</div>}
                    </td>
                    {s.days.map((d) => (
                      <td key={d.date} className={dayCls(d)} title={(r.notes[d.date] || []).join('\n')}>{r.cells[d.date] ? fmtHM(r.cells[d.date]) : ''}</td>
                    ))}
                    <td className="tsnum"><b>{fmtHM(r.totalMin)}</b></td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td className="tskey">Итого за день</td>
                  {s.days.map((d) => <td key={d.date} className={dayCls(d)}><b>{d.loggedMin ? fmtHM(d.loggedMin) : ''}</b></td>)}
                  <td className="tsnum"><b>{fmtHM(s.totals.loggedMin)}</b></td>
                </tr>
                <tr className="muted">
                  <td className="tskey">Норма</td>
                  {s.days.map((d) => <td key={d.date} className={dayCls(d)}>{d.normMin ? fmtHM(d.normMin) : '—'}</td>)}
                  <td className="tsnum">{fmtHM(s.totals.normMin)}</td>
                </tr>
                <tr>
                  <td className="tskey">Не затрекано</td>
                  {s.days.map((d) => (
                    <td key={d.date} className={dayCls(d)}>
                      {d.missingMin > 0
                        ? <button className="tsmiss" title="Открыть «День до нормы» на эту дату" onClick={() => onFill(d.date)}>−{fmtHM(d.missingMin)}</button>
                        : d.overMin > 0 ? <span className="xs warn" title="Больше нормы">+{fmtHM(d.overMin)}</span>
                        : d.past && d.normMin > 0 ? <span className="ok">✓</span> : ''}
                    </td>
                  ))}
                  <td className="tsnum">{s.totals.missingMin > 0 ? <b className="bad">−{fmtHM(s.totals.missingMin)}</b> : <span className="ok">✓</span>}</td>
                </tr>
              </tfoot>
            </table>
          </div>}
          <div className="xs muted" style={{ marginTop: 6 }}>Все мои записи Tempo, в том числе внесённые не из ThreadWork.{view === 'table' && ' Наведи на ячейку — комментарии записей.'} «Не затрекано» считается по прошедшим дням и сегодня; нажми на него — откроется «День до нормы» на эту дату.</div>
        </>
      )}
      {!s && loading && <div className="empty">Загружаю табель…</div>}
    </div>
  );
}

/** Вид «Список» как в Tempo: колонка на день — сколько из нормы, полоска, «+» (День до нормы) и карточки записей.
 *  Выходные без записей не показываем, как Tempo. */
function TsList({ days, go, onFill }) {
  const shown = days.filter((d) => d.normMin > 0 || d.entries.length);
  if (!shown.length) return <div className="empty">За период рабочих дней и записей нет</div>;
  return (
    <div className="tslist" style={shown.length <= 7 ? { gridTemplateColumns: `repeat(${shown.length}, minmax(170px, 1fr))` } : undefined}>
      {shown.map((d) => {
        const full = d.normMin > 0 && d.loggedMin >= d.normMin;
        const pct = d.normMin ? Math.min(100, Math.round((d.loggedMin / d.normMin) * 100)) : (d.loggedMin ? 100 : 0);
        return (
          <div key={d.date} className={['tscol', d.today ? 'now' : '', d.normMin === 0 ? 'free' : ''].filter(Boolean).join(' ')}>
            <div className="tshead" title={d.type ? `${d.date} · ${d.type}` : d.date}>
              <span><b>{WD[d.weekday]}</b> {Number(d.date.slice(8))}{d.date.slice(5, 7) !== days[0].date.slice(5, 7) || days.length > 7 ? `.${d.date.slice(5, 7)}` : ''}</span>
              <span><b>{fmtHM(d.loggedMin)}</b> из {fmtHM(d.normMin)}</span>
            </div>
            <div className="tsbar"><div className={full ? 'ok' : ''} style={{ width: pct + '%' }} /></div>
            <div className="tsstate">
              {d.missingMin > 0
                ? <button className="tsmiss" title="Открыть «День до нормы» на эту дату" onClick={() => onFill(d.date)}>не затрекано {fmtHM(d.missingMin)}</button>
                : d.overMin > 0 ? <span className="xs warn">+{fmtHM(d.overMin)} сверх нормы</span>
                : d.past && d.normMin > 0 ? <span className="xs ok">норма ✓</span> : <span className="xs muted">&nbsp;</span>}
            </div>
            <button className="tsadd" title="Списать время на этот день — «День до нормы»" onClick={() => onFill(d.date)}>+</button>
            {d.entries.map((e, i) => (
              <div key={e.id ?? i} className="tscard" title={e.note || e.summary}>
                <div className="tsctitle">{e.summary || e.key}</div>
                {e.note && <div className="xs muted tscnote">{e.note}</div>}
                <div className="tscfoot">
                  {e.key.startsWith('#') ? <span className="xs muted">{e.key}</span> : <Chip tone="acc" onClick={() => go('board', { key: e.key })}>{e.key}</Chip>}
                  {e.claude && <span className="xs muted" title="Вид работы «Claude AI …»">Claude</span>}
                  <b className="tscmin">{fmtHM(e.min)}</b>
                </div>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** Моя задача (я исполнитель в Jira) или чужая — чтобы было видно, куда списываю время. */
function OwnerTag({ o }) {
  if (!o) return null;
  return o.mine
    ? <span className="xs ok" title="Ты исполнитель задачи в Jira"> моя</span>
    : <span className="xs warn" title={o.summary || ''}> чужая{o.assignee ? ` · ${o.assignee}` : ' · без исполнителя'}</span>;
}

export default function Time({ go }) {
  const busyKeys = useBusyKeys();
  const [tab, setTab] = useState(() => localStorage.getItem('timeTab') || 'pending');
  const [fillDate, setFillDate] = useState('');
  useEffect(() => { localStorage.setItem('timeTab', tab); }, [tab]);
  const [data, setData] = useState(null);
  const [edits, setEdits] = useState({}); // id → { on, minutes, description }
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [manual, setManual] = useState({ key: '', activity: 'development', minutes: '', date: today(), description: '' });

  useEffect(() => {
    api.timeList().then(setData);
    return api.onTime(setData);
  }, []);

  // исполнитель задач из Jira: для несписанного, уже списанного и введённой вручную
  const [owners, setOwners] = useState({});
  const manualKey = manual.key.trim().toUpperCase();
  const keysWanted = data ? [...new Set([...data.pending.map((p) => p.key), ...data.logged.slice(0, 40).map((l) => l.key), ...(/^[A-Z][A-Z0-9]+-\d+$/.test(manualKey) ? [manualKey] : [])])] : [];
  const missing = keysWanted.filter((k) => !(k in owners)).join(',');
  useEffect(() => {
    if (!missing) return;
    const t = setTimeout(() => {
      api.timeOwners(missing.split(',')).then((o) => setOwners((x) => ({ ...x, ...Object.fromEntries(missing.split(',').map((k) => [k, o[k] || null])), ...o }))).catch(() => {});
    }, 400);
    return () => clearTimeout(t);
  }, [missing]);

  if (!data) return <div className="empty">Загружаю…</div>;

  // значение строки: правка человека поверх накопленного (минуты всегда округляются вверх; меньше 30 секунд по умолчанию не отмечаем)
  const row = (p) => {
    const auto = minutesUp(p.ms);
    const e = edits[p.id] || {};
    return {
      // пока агент по задаче работает, строку не отмечаем: время ещё растёт (отметить можно вручную)
      on: e.on ?? (p.ms >= 30000 && !busyKeys.has(p.key)),
      minutes: e.minutes ?? String(auto),
      description: e.description ?? `${label(p.activity)} (ThreadWork)`,
      auto,
    };
  };
  const edit = (id, patch) => setEdits((x) => ({ ...x, [id]: { ...x[id], ...patch } }));
  const chosen = data.pending.filter((p) => row(p).on);
  const totalMin = chosen.reduce((n, p) => n + (Number(row(p).minutes) || 0), 0);
  // всё несписанное по задаче (с правками) — съест её оценку
  const pendingMin = {};
  for (const p of data.pending) pendingMin[p.key] = (pendingMin[p.key] || 0) + (Number(row(p).minutes) || 0);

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
      return { pendingId: p.id, pendingMs: p.ms, key: p.key, date: p.date, activity: p.activity, minutes: Number(v.minutes), description: v.description };
    }));
    setEdits({});
  }

  async function saveManual() {
    const r = await send([{ ...manual, activityLabel: label(manual.activity), key: manual.key.trim().toUpperCase(), minutes: Number(manual.minutes) }]);
    if (r?.done.length) setManual((m) => ({ ...m, minutes: '', description: '' }));
  }

  async function drop(p) {
    setData(await api.timeRemove([p.id]));
  }

  const tabs = (
    <div className="seg" style={{ marginBottom: 12 }}>
      <button className={tab === 'pending' ? 'on' : ''} onClick={() => setTab('pending')}>К списанию{data.pending.length ? ` (${data.pending.length})` : ''}</button>
      <button className={tab === 'sheet' ? 'on' : ''} onClick={() => setTab('sheet')}>Табель по дням</button>
    </div>
  );

  if (tab === 'sheet') {
    return (
      <div className="scroll">
        <div className="timepage">
          {tabs}
          <Timesheet go={go} onFill={(d) => { setFillDate(d); setTab('pending'); setTimeout(() => document.querySelector('.dayfill')?.scrollIntoView({ behavior: 'smooth' }), 50); }} />
        </div>
      </div>
    );
  }

  return (
    <div className="scroll">
      <div className="timepage">
        {tabs}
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
                    <td><Chip tone="acc" onClick={() => go('board', { key: p.key })}>{p.key}</Chip><OwnerTag o={owners[p.key]} />{busyKeys.has(p.key) && <div className="xs warn">агент ещё работает</div>}</td>
                    <td className="small">{p.date}</td>
                    <td className="small">{label(p.activity)}</td>
                    <td>
                      <input type="number" min="1" style={{ width: 70 }} value={v.minutes} onChange={(e) => edit(p.id, { minutes: e.target.value })} />
                      {String(v.auto) !== String(v.minutes) && <div className="xs muted">по факту {v.auto} мин</div>}
                      {overEstimateMin(owners[p.key], pendingMin[p.key]) > 0 && <div className="xs bad" title="Оценка задачи меньше, чем уже списано в Jira плюс несписанное здесь. Время Claude фактическое — уменьши вручную, если нужно.">задача за оценкой: +{fmtMin(overEstimateMin(owners[p.key], pendingMin[p.key]))}</div>}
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

        <DayFill pending={data.pending} row={row} pendingMin={pendingMin} send={send} busy={busy} go={go} initialDate={fillDate} />

        <h4 style={{ marginTop: 28 }}>Добавить вручную</h4>
        <div className="manualrow">
          <span><input placeholder="NHQ-1234" style={{ width: 110 }} value={manual.key} onChange={(e) => setManual({ ...manual, key: e.target.value })} /><OwnerTag o={owners[manualKey]} /></span>
          <KindSelect value={manual.activity} onChange={(activity) => setManual({ ...manual, activity })} />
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
                    <td><Chip tone="acc" onClick={() => go('board', { key: l.key })}>{l.key}</Chip><OwnerTag o={owners[l.key]} /></td>
                    <td className="small">{l.date}</td>
                    <td className="small">{label(l.activity, l.activityLabel)}</td>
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

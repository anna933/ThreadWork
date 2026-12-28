import React, { useEffect, useMemo, useState } from 'react';
import { api, ago } from './ui.jsx';
import { planWaits } from './devpick.mjs';
import Board from './Board.jsx';
import Reviews from './Reviews.jsx';
import Dev from './Dev.jsx';
import Settings from './Settings.jsx';
import Daily from './Daily.jsx';
import Time from './Time.jsx';
import UsageWidget from './Usage.jsx';
import { isUnread, seedSeen, pruneSeen } from './unread.mjs';

export default function App() {
  const [tab, setTab] = useState('board');
  const [board, setBoard] = useState({ loading: true });
  const [reviews, setReviews] = useState({ loading: true });
  const [daily, setDaily] = useState({ data: [] });
  const [runs, setRuns] = useState([]);
  const [settings, setSettings] = useState(null);
  const [focus, setFocus] = useState({}); // { key } или { id } для перехода из уведомления
  const [refreshing, setRefreshing] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [timePending, setTimePending] = useState(0);
  // когда каждый чат последний раз был открыт «Разработки»: { [runId]: ms } — для пометки новых ответов
  const [seen, setSeen] = useState(() => { try { return JSON.parse(localStorage.getItem('devSeen')); } catch { return null; } });
  useEffect(() => { if (seen) localStorage.setItem('devSeen', JSON.stringify(seen)); }, [seen]);
  const markSeen = (id) => setSeen((s) => ({ ...(s || {}), [id]: Date.now() }));

  useEffect(() => {
    api.getSettings().then(setSettings);
    api.devList().then((list) => { setRuns(list); setSeen((s) => (s ? pruneSeen(list, s) : seedSeen(list, {}))); });
    api.dailyList().then((d) => setDaily({ data: d }));
    const countTime = (l) => setTimePending(l.pending.filter((p) => p.ms >= 30000).length);
    api.timeList().then(countTime);
    const offs = [
      api.onTime(countTime),
      api.onBoard((r) => setBoard(r.ok ? { data: r.data } : (prev) => ({ ...prev, error: r.error, loading: false }))),
      api.onReviews((r) => setReviews(r.ok ? { data: r.data } : (prev) => ({ ...prev, error: r.error, loading: false }))),
      api.onDevUpdate((r) => setRuns((list) => [r, ...list.filter((x) => x.id !== r.id)])),
      api.onDevRemoved((id) => setRuns((list) => list.filter((x) => x.id !== id))),
      api.onNav((n) => { if (n.tab === 'usage') setUsageOpen(true); else { setTab(n.tab); setFocus(n); } }),
      api.onDaily((r) => setDaily((prev) => ({
        data: r.data || prev.data, busy: !!r.busy, error: r.ok ? null : r.error,
      }))),
    ];
    return () => offs.forEach((f) => f());
  }, []);

  // Первый запуск без токена — сразу в настройки
  useEffect(() => {
    if (settings && !settings.hasJiraToken) setTab('settings');
  }, [settings?.hasJiraToken]);

  const runsByKey = useMemo(() => {
    const m = {};
    for (const r of runs) (m[r.key] ||= []).push(r);
    return m;
  }, [runs]);

  const reviewCount = (reviews.data?.items || []).reduce((n, i) => n + i.mrs.filter((m) => m.review?.needsAction).length, 0);
  const running = runs.filter((r) => ['running', 'preparing', 'queued'].includes(r.status)).length;
  const waiting = runs.filter((r) => r.needsAnswer || (r.approvalAsks || []).some((a) => a.state === 'ask')
    || (r.permissionAsks || []).some((a) => a.state === 'ask')
    || (r.findingAsks || []).some((a) => a.state === 'ask') || planWaits(r)).length;
  const unread = seen ? runs.filter((r) => isUnread(r, seen)).length : 0;

  async function refreshAll() {
    setRefreshing(true);
    try { await api.refresh(); } finally { setRefreshing(false); }
  }

  const go = (t, f = {}) => { setTab(t); setFocus(f); };

  return (
    <div className="app">
      <div className="top">
        <span className="brand">ThreadWork</span>
        <Tab id="board" tab={tab} set={go}>Доска</Tab>
        <Tab id="reviews" tab={tab} set={go} n={reviewCount} tone="bad">Ревью</Tab>
        <Tab id="dev" tab={tab} set={go} n={running} tone="acc" extra={<>{waiting ? <span className="badge c-bad" title="Claude ждёт ответа">❓ {waiting}</span> : null}{unread ? <span className="badge c-acc" title="Новые ответы Claude в чатах, которые ещё не открыты">● {unread}</span> : null}</>}>Разработка</Tab>
        <Tab id="daily" tab={tab} set={go}>Дейлик</Tab>
        <Tab id="time" tab={tab} set={go} n={timePending} tone="acc">Время</Tab>
        <Tab id="settings" tab={tab} set={go}>Настройки</Tab>
        <span className="spacer" />
        <UsageWidget open={usageOpen} setOpen={setUsageOpen} />
        <span className="muted small" style={{ marginRight: 8 }}>
          {board.data ? `${board.data.board.name}${board.data.sprint ? ` · ${board.data.sprint.name}` : ''} · ${ago(board.data.loadedAt)}` : ''}
        </span>
        <button className="small" onClick={refreshAll} disabled={refreshing}>{refreshing ? 'Обновляю…' : 'Обновить'}</button>
      </div>
      <div className="content">
        {tab === 'board' && <Board state={board} runsByKey={runsByKey} settings={settings?.settings} focus={focus} go={go} />}
        {tab === 'reviews' && <Reviews state={reviews} board={board.data} go={go} runsByKey={runsByKey} />}
        {tab === 'dev' && <Dev runs={runs} focus={focus} seen={seen} markSeen={markSeen} jiraBase={settings?.settings?.jira?.baseUrl} issues={[...(board.data?.issues || []), ...(reviews.data?.items || [])]} />}
        {tab === 'time' && <Time go={go} />}
        {tab === 'daily' &&<Daily state={daily} settings={settings?.settings} />}
        {tab === 'settings' && <Settings initial={settings} onSaved={(s) => { setSettings(s); api.refresh(); }} onUi={setSettings} />}
      </div>
    </div>
  );
}

function Tab({ id, tab, set, n, tone, extra, children }) {
  return (
    <button className={`tab ${tab === id ? 'on' : ''}`} onClick={() => set(id)}>
      {children}{n ? <span className={`badge c-${tone}`}>{n}</span> : null}{extra}
    </button>
  );
}

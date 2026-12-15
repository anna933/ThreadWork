import React, { useEffect, useMemo, useState } from 'react';
import { api, ago, setGender } from './ui.jsx';
import Board from './Board.jsx';
import Reviews from './Reviews.jsx';
import Feed from './Feed.jsx';
import Dev from './Dev.jsx';
import Settings from './Settings.jsx';
import Daily from './Daily.jsx';
import Time from './Time.jsx';
import UsageWidget from './Usage.jsx';

export default function App() {
  const [tab, setTab] = useState('board');
  const [board, setBoard] = useState({ loading: true });
  const [reviews, setReviews] = useState({ loading: true });
  const [feed, setFeed] = useState({ loading: true });
  const [daily, setDaily] = useState({ data: [] });
  const [runs, setRuns] = useState([]);
  const [settings, setSettings] = useState(null);
  const [focus, setFocus] = useState({}); // { key } или { id } для перехода из уведомления
  const [refreshing, setRefreshing] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [timePending, setTimePending] = useState(0);

  useEffect(() => {
    api.getSettings().then(setSettings);
    api.devList().then(setRuns);
    api.dailyList().then((d) => setDaily({ data: d }));
    const countTime = (l) => setTimePending(l.pending.filter((p) => p.ms >= 30000).length);
    api.timeList().then(countTime);
    const offs = [
      api.onTime(countTime),
      api.onBoard((r) => setBoard(r.ok ? { data: r.data } : (prev) => ({ ...prev, error: r.error, loading: false }))),
      api.onReviews((r) => setReviews(r.ok ? { data: r.data } : (prev) => ({ ...prev, error: r.error, loading: false }))),
      api.onFeed((r) => setFeed(r.ok ? { data: r.data } : (prev) => ({ ...prev, error: r.error, loading: false }))),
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

  setGender(settings?.settings?.ui?.gender); // до отрисовки: тексты о разработчике в нужном роде

  const runsByKey = useMemo(() => {
    const m = {};
    for (const r of runs) (m[r.key] ||= []).push(r);
    return m;
  }, [runs]);

  const feedByKey = useMemo(() => {
    const m = {};
    for (const it of feed.data?.items || []) if (!it.isBot) for (const k of it.keys || []) (m[k] ||= []).push(it);
    return m;
  }, [feed.data]);

  const reviewCount = (reviews.data?.items || []).reduce((n, i) => n + i.mrs.filter((m) => m.review?.needsAction).length, 0);
  const running = runs.filter((r) => ['running', 'preparing', 'queued'].includes(r.status)).length;
  const waiting = runs.filter((r) => r.needsAnswer || (r.approvalAsks || []).some((a) => a.state === 'ask')
    || (r.findingAsks || []).some((a) => a.state === 'ask')).length;
  const feedCount = (feed.data?.items || []).filter((x) => !x.isBot).length;

  async function refreshAll() {
    setRefreshing(true);
    try { await api.refresh(); } finally { setRefreshing(false); }
  }

  const go = (t, f = {}) => { setTab(t); setFocus(f); };

  return (
    <div className="app">
      <div className="top">
        <span className="brand">ThreadWork</span>
        <Tab id="board" tab={tab} set={setTab}>Доска</Tab>
        <Tab id="reviews" tab={tab} set={setTab} n={reviewCount} tone="bad">Ревью</Tab>
        <Tab id="dev" tab={tab} set={setTab} n={running} tone="acc" extra={waiting ? <span className="badge c-bad" title="Claude ждёт ответа">❓ {waiting}</span> : null}>Разработка</Tab>
        <Tab id="daily" tab={tab} set={setTab}>Дейлик</Tab>
        <Tab id="time" tab={tab} set={setTab} n={timePending} tone="acc">Время</Tab>
        <Tab id="settings" tab={tab} set={setTab}>Настройки</Tab>
        <span className="spacer" />
        <UsageWidget open={usageOpen} setOpen={setUsageOpen} />
        <span className="muted small" style={{ marginRight: 8 }}>
          {board.data ? `${board.data.board.name}${board.data.sprint ? ` · ${board.data.sprint.name}` : ''} · ${ago(board.data.loadedAt)}` : ''}
        </span>
        <button className="small" onClick={refreshAll} disabled={refreshing}>{refreshing ? 'Обновляю…' : 'Обновить'}</button>
        <Tab id="feed" tab={tab} set={setTab} n={feedCount} tone="bad">Лента</Tab>
      </div>
      <div className="content">
        {tab === 'board' && <Board state={board} runsByKey={runsByKey} feedByKey={feedByKey} settings={settings?.settings} focus={focus} go={go} />}
        {tab === 'reviews' && <Reviews state={reviews} board={board.data} go={go} runsByKey={runsByKey} />}
        {tab === 'feed' && <Feed state={feed} go={go} />}
        {tab === 'dev' && <Dev runs={runs} focus={focus} />}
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

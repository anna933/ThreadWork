import React, { useState } from 'react';
import { api, Chip, open, ago } from './ui.jsx';

export default function Feed({ state, go }) {
  const [src, setSrc] = useState('all');
  const [showBots, setShowBots] = useState(false);
  const [hidden, setHidden] = useState(() => new Set());

  if (state.error && !state.data) return <div className="scroll"><div className="err">{state.error}</div></div>;
  if (!state.data) return <div className="empty">Загружаю ленту…</div>;
  const all = state.data.items.filter((x) => !hidden.has(x.id));
  const bots = all.filter((x) => x.isBot).length;
  const items = all.filter((x) => (src === 'all' || x.source === src) && (showBots || !x.isBot));

  async function dismiss(x) {
    setHidden(new Set([...hidden, x.id]));
    try { await api.dismissFeed(x); } catch (e) { alert(e.message); }
  }

  return (
    <div className="scroll">
      <div className="toolbar">
        <div className="seg">
          {[['all', 'Все'], ['slack', 'Slack'], ['gitlab', 'GitLab']].map(([v, t]) => <button key={v} className={src === v ? 'on' : ''} onClick={() => setSrc(v)}>{t}</button>)}
        </div>
        {bots > 0 && <label className="small"><input type="checkbox" checked={showBots} onChange={(e) => setShowBots(e.target.checked)} /> показать Duo ({bots})</label>}
      </div>
      {state.data.errors?.map((e) => <div key={e} className="err">{e}</div>)}
      <div className="list">
        {!items.length && <div className="empty">Новых уведомлений нет</div>}
        {items.map((x) => (
          <div className="row" key={x.id}>
            <Chip tone={x.source === 'slack' ? 'vio' : 'or'}>{x.source === 'slack' ? 'Slack' : 'GitLab'}</Chip>
            <div>
              <div>{x.title} <span className="faint xs">{ago(x.ts)}</span></div>
              {x.text && <div className="small muted" style={{ whiteSpace: 'pre-wrap' }}>{x.text.slice(0, 300)}</div>}
              {x.keys?.map((k) => <Chip key={k} tone="acc" onClick={() => go('board', { key: k })}>→ {k}</Chip>)}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {x.url && <button className="small" onClick={() => open(x.url)}>Открыть ↗</button>}
              <button className="small" onClick={() => dismiss(x)}>{x.source === 'gitlab' ? 'Готово' : 'Прочитано'}</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

import React, { useEffect, useState } from 'react';
import { api, ModelPicker } from './ui.jsx';

const clone = (x) => JSON.parse(JSON.stringify(x));

export default function Settings({ initial, onSaved, onUi }) {
  const [s, setS] = useState(initial ? clone(initial.settings) : null);
  const [jiraToken, setJiraToken] = useState('');
  const [tempoToken, setTempoToken] = useState('');
  const [slackToken, setSlackToken] = useState('');
  const [boards, setBoards] = useState(null);
  const [checks, setChecks] = useState({});
  const [saved, setSaved] = useState('');

  useEffect(() => { if (initial && !s) setS(clone(initial.settings)); }, [initial]);
  if (!s) return <div className="empty">Загружаю…</div>;

  const set = (path, value) => {
    const next = clone(s);
    const parts = path.split('.');
    let o = next;
    for (const p of parts.slice(0, -1)) o = o[p];
    o[parts[parts.length - 1]] = value;
    setS(next);
  };

  async function check(name, fn) {
    setChecks((c) => ({ ...c, [name]: '…' }));
    try { const r = await fn(); setChecks((c) => ({ ...c, [name]: `✓ ${r}` })); }
    catch (e) { setChecks((c) => ({ ...c, [name]: `✗ ${e.message}` })); }
  }

  async function save() {
    if (jiraToken) await api.setSecret('jiraToken', jiraToken);
    if (tempoToken) await api.setSecret('tempoToken', tempoToken);
    if (slackToken) await api.setSecret('slackUserToken', slackToken);
    await api.setSettings(s);
    setJiraToken(''); setTempoToken(''); setSlackToken('');
    const fresh = await api.getSettings();
    setSaved('Сохранено');
    setTimeout(() => setSaved(''), 2500);
    onSaved(fresh);
  }

  async function loadBoards() {
    try { setBoards(await api.boards()); } catch (e) { setChecks((c) => ({ ...c, boards: `✗ ${e.message}` })); }
  }

  const updProject = (pi, fn) => { const next = clone(s); fn(next.projects[pi]); setS(next); };

  // Оформление применяется и сохраняется сразу — отдельно от остальных несохранённых правок формы
  async function pickUi(patch) {
    setS((cur) => ({ ...cur, ui: { ...cur.ui, ...patch } }));
    if (patch.theme) await api.setTheme(patch.theme);
    const fresh = await api.getSettings();
    await api.setSettings({ ...fresh.settings, ui: { ...fresh.settings.ui, ...patch } });
    onUi?.(await api.getSettings());
  }
  const pickTheme = (theme) => pickUi({ theme });
  const theme = s.ui?.theme || 'system';

  return (
    <div className="scroll">
      <div className="settings">
        <fieldset>
          <legend>Оформление</legend>
          <div className="grid2">
            <span>Тема</span>
            <span className="seg" style={{ justifySelf: 'start' }}>
              {[['system', 'Как в Windows'], ['light', '☀ Светлая'], ['dark', '☾ Тёмная']].map(([v, t]) => (
                <button key={v} className={theme === v ? 'on' : ''} onClick={() => pickTheme(v)}>{t}</button>
              ))}
            </span>
          </div>
        </fieldset>

        <fieldset>
          <legend>Jira</legend>
          <div className="grid2">
            <span>URL</span><input value={s.jira.baseUrl} onChange={(e) => set('jira.baseUrl', e.target.value)} />
            <span>Email</span><input value={s.jira.email} placeholder="name@company.com" onChange={(e) => set('jira.email', e.target.value)} />
            <span>API-токен</span>
            <span>
              <input type="password" style={{ width: 320 }} value={jiraToken} placeholder={initial.hasJiraToken ? 'сохранён — введи, чтобы заменить' : 'id.atlassian.com → Security → API tokens'} onChange={(e) => setJiraToken(e.target.value)} />
              {' '}<button className="small" onClick={() => check('jira', async () => { if (jiraToken) await api.setSecret('jiraToken', jiraToken); await api.setSettings(s); return api.checkJira(); })}>Проверить</button>
              {' '}<span className="small">{checks.jira}</span>
            </span>
            <span>Доска</span>
            <span>
              {boards ? (
                <select value={s.jira.boardId || ''} onChange={(e) => { const b = boards.find((x) => String(x.id) === e.target.value); setS((cur) => ({ ...cur, jira: { ...cur.jira, boardId: b?.id, boardName: b?.name } })); }}>
                  {boards.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.type}{b.project ? `, ${b.project}` : ''})</option>)}
                </select>
              ) : <span>{s.jira.boardName || '—'} </span>}
              {' '}<button className="small" onClick={loadBoards}>Выбрать доску</button> <span className="small">{checks.boards}</span>
            </span>
            <span>Только мои задачи</span>
            <span><input type="checkbox" checked={s.jira.onlyMine} onChange={(e) => set('jira.onlyMine', e.target.checked)} /> <span className="muted small">грузить с доски только задачи, назначенные на меня</span></span>
          </div>
        </fieldset>

        <fieldset>
          <legend>Tempo — время Claude</legend>
          <div className="grid2">
            <span>API-токен</span>
            <span>
              <input type="password" style={{ width: 320 }} value={tempoToken} placeholder={initial.hasTempoToken ? 'сохранён — введи, чтобы заменить' : 'Tempo → Settings → API integration'} onChange={(e) => setTempoToken(e.target.value)} />
              {' '}<button className="small" onClick={() => check('tempo', async () => { if (tempoToken) await api.setSecret('tempoToken', tempoToken); await api.setSettings(s); return api.checkTempo(); })}>Проверить</button>
              {' '}<span className="small">{checks.tempo}</span>
            </span>
            <span>Адрес API</span><input value={s.tempo?.baseUrl || ''} placeholder="https://api.tempo.io/4" onChange={(e) => set('tempo.baseUrl', e.target.value)} />
            <span>Норма дня, ч</span>
            <span><input type="number" min="1" max="24" step="0.5" style={{ width: 70 }} value={s.tempo?.dayHours ?? 8} onChange={(e) => set('tempo.dayHours', Number(e.target.value) || 8)} /> <span className="xs muted">если график Tempo недоступен; обычно норма берётся из графика (выходные, отпуск, сокращённые дни)</span></span>
            <span>Служебная задача</span>
            <span><input style={{ width: 110 }} value={s.tempo?.fillKey || ''} placeholder="NHQ-1234" onChange={(e) => set('tempo.fillKey', e.target.value.trim().toUpperCase())} /> <span className="xs muted">куда при добивке дня до нормы относить остаток, который не влез в оценки задач; пусто — остаток не распределяется</span></span>
            <span />
            <span className="xs muted">Время работы Claude копится на вкладке «Время» по задачам и видам работы (Claude AI Research / Code review / Development / Testing). В Tempo оно уходит только по кнопке, с твоего аккаунта.</span>
          </div>
        </fieldset>

        <fieldset>
          <legend>Slack — сообщение ревьюеру</legend>
          <div className="grid2">
            <span>Токен пользователя</span>
            <span>
              <input type="password" style={{ width: 320 }} value={slackToken} placeholder={initial.hasSlackToken ? 'сохранён — введи, чтобы заменить' : 'xoxp-…'} onChange={(e) => setSlackToken(e.target.value.trim())} />
              {' '}<button className="small" onClick={() => check('slack', async () => { if (slackToken) await api.setSecret('slackUserToken', slackToken); return api.checkSlack(); })}>Проверить</button>
              {initial.hasSlackToken && <>{' '}<button className="small" onClick={() => check('slack', async () => { await api.setSecret('slackUserToken', ''); setSlackToken(''); onSaved(await api.getSettings()); return 'токен удалён'; })}>Удалить</button></>}
              {' '}<span className="small">{checks.slack}</span>
            </span>
            <span />
            <span className="xs muted">Для кнопки «Ревьюеру в Slack» на доске: личное сообщение от вашего имени. api.slack.com/apps → своё приложение → OAuth &amp; Permissions → User Token Scopes: chat:write, im:write, users:read, users:read.email → Install to Workspace. Ленту и переписку приложение не читает. Без токена текст можно скопировать.</span>
          </div>
        </fieldset>

        <fieldset>
          <legend>GitLab (через glab)</legend>
          <div className="grid2">
            <span>Хост</span><input value={s.gitlab.host} onChange={(e) => set('gitlab.host', e.target.value)} />
            <span>Группа</span><input value={s.gitlab.group} placeholder="hq" onChange={(e) => set('gitlab.group', e.target.value)} />
            <span>Боты</span><input value={(s.gitlab.bots || []).join(', ')} onChange={(e) => set('gitlab.bots', e.target.value.split(/[\s,]+/).filter(Boolean))} />
            <span />
            <span><button className="small" onClick={() => check('gitlab', async () => { await api.setSettings(s); return api.checkGitlab(); })}>Проверить glab</button> <span className="small">{checks.gitlab}</span></span>
          </div>
        </fieldset>

        {s.projects.map((p, pi) => (
          <fieldset key={pi}>
            <legend>Проект {p.jiraProject}</legend>
            <div className="grid2" style={{ marginBottom: 10 }}>
              <span>Ключ Jira</span><input style={{ width: 120 }} value={p.jiraProject} onChange={(e) => updProject(pi, (x) => { x.jiraProject = e.target.value.toUpperCase(); })} />
              <span>Линии (целевые ветки)</span><input value={p.lines.join(', ')} onChange={(e) => updProject(pi, (x) => { x.lines = e.target.value.split(/[\s,]+/).filter(Boolean); })} />
              <span>Шаблон ветки</span><span><input style={{ width: 200 }} value={p.branchTemplate} onChange={(e) => updProject(pi, (x) => { x.branchTemplate = e.target.value; })} /> <span className="xs muted">{'{key}'} и {'{line}'}, например NHQ-6774-hq</span></span>
            </div>
            <div className="repo xs muted"><span>Имя</span><span>GitLab-проект</span><span>Локальный клон</span><span>Базы ({p.lines.join(' / ')})</span><span>Команда тестов</span><span /></div>
            {p.repos.map((r, ri) => (
              <div className="repo" key={ri}>
                <input value={r.name} onChange={(e) => updProject(pi, (x) => { x.repos[ri].name = e.target.value; })} />
                <input value={r.gitlab} onChange={(e) => updProject(pi, (x) => { x.repos[ri].gitlab = e.target.value; })} />
                <span style={{ display: 'flex', gap: 4 }}>
                  <input style={{ flex: 1 }} value={r.path} placeholder="D:\\Work\\hq" onChange={(e) => updProject(pi, (x) => { x.repos[ri].path = e.target.value; })} />
                  <button className="small" onClick={async () => { const d = await api.pickFolder(); if (d) updProject(pi, (x) => { x.repos[ri].path = d; }); }}>…</button>
                </span>
                <input value={p.lines.map((l) => r.bases?.[l] || '').join(' / ')} title="целевая ветка в этом репозитории для каждой линии"
                  onChange={(e) => updProject(pi, (x) => { const v = e.target.value.split('/').map((t) => t.trim()); x.repos[ri].bases = Object.fromEntries(p.lines.map((l, k) => [l, v[k] || ''])); })} />
                <input value={r.testCommand} placeholder="dotnet test" onChange={(e) => updProject(pi, (x) => { x.repos[ri].testCommand = e.target.value; })} />
                <span style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                  <label className="xs" title="включён по умолчанию при запуске"><input type="checkbox" checked={r.defaultOn} onChange={(e) => updProject(pi, (x) => { x.repos[ri].defaultOn = e.target.checked; })} />по умолч.</label>
                  <button className="small" onClick={() => updProject(pi, (x) => { x.repos.splice(ri, 1); })}>✕</button>
                </span>
              </div>
            ))}
            <button className="small" onClick={() => updProject(pi, (x) => { x.repos.push({ name: '', gitlab: '', path: '', bases: Object.fromEntries(p.lines.map((l) => [l, l])), testCommand: '', defaultOn: false }); })}>+ репозиторий</button>
            {' '}<button className="small" onClick={() => { const next = clone(s); next.projects.splice(pi, 1); setS(next); }}>Удалить проект</button>
          </fieldset>
        ))}
        <button className="small" style={{ marginBottom: 14 }} onClick={() => setS({ ...s, projects: [...s.projects, { jiraProject: '', lines: ['main'], branchTemplate: '{key}-{line}', repos: [] }] })}>+ проект</button>

        <fieldset>
          <legend>Отчёт для дейлика</legend>
          <div className="grid2">
            <span>Собирать автоматически</span>
            <span><input type="checkbox" checked={s.daily?.enabled !== false} onChange={(e) => setS({ ...s, daily: { ...s.daily, enabled: e.target.checked } })} /> и присылать уведомление</span>
            <span>Время</span>
            <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="time" value={s.daily?.time || '07:00'} onChange={(e) => setS({ ...s, daily: { ...s.daily, time: e.target.value } })} />
              <select value={s.daily?.timezone || 'Etc/GMT+5'} onChange={(e) => setS({ ...s, daily: { ...s.daily, timezone: e.target.value } })}>
                <option value="Etc/GMT+5">EST круглый год (UTC−5, летом это 8:00 по Майами)</option>
                <option value="America/New_York">Восточное время, Майами — EST зимой, EDT летом</option>
                <option value="Europe/Moscow">Москва</option>
                <option value="Europe/Kyiv">Киев</option>
                <option value="Europe/Warsaw">Варшава</option>
                <option value="UTC">UTC</option>
              </select>
            </span>
            <span>Только будни</span>
            <span><input type="checkbox" checked={s.daily?.weekdaysOnly !== false} onChange={(e) => setS({ ...s, daily: { ...s.daily, weekdaysOnly: e.target.checked } })} /> <span className="xs muted">в понедельник отчёт охватывает период с пятницы</span></span>
            <span>Краткая версия от Claude</span>
            <span><input type="checkbox" checked={s.daily?.useClaude !== false} onChange={(e) => setS({ ...s, daily: { ...s.daily, useClaude: e.target.checked } })} /> <span className="xs muted">3–6 пунктов «Кратко» сверху, модель — как для пересказа задач</span></span>
          </div>
        </fieldset>

        <fieldset>
          <legend>Claude Code</legend>
          <div className="grid2">
            <span>Папка задач (разработка)</span>
            <span style={{ display: 'flex', gap: 4 }}>
              <input style={{ flex: 1 }} value={s.dev.worktreesDir} onChange={(e) => set('dev.worktreesDir', e.target.value)} />
              <button className="small" onClick={async () => { const d = await api.pickFolder(); if (d) set('dev.worktreesDir', d); }}>…</button>
            </span>
            <span>Worktree разработки</span>
            <span style={{ display: 'flex', gap: 12 }}>
              <label><input type="radio" name="devWt" checked={!s.dev.worktreesInClone} onChange={() => set('dev.worktreesInClone', false)} /> в папке задач</label>
              <label><input type="radio" name="devWt" checked={!!s.dev.worktreesInClone} onChange={() => set('dev.worktreesInClone', true)} /> в клоне: .claude\worktrees</label>
            </span>
            <span />
            <span className="xs muted">В папке задач: &lt;папка&gt;\&lt;задача&gt;-&lt;линия&gt;\&lt;репозиторий&gt;. В клоне: &lt;клон&gt;\.claude\worktrees\&lt;задача&gt;-&lt;линия&gt;, а папка задачи остаётся рабочей папкой агента и сессии Claude. Уже созданные worktree не переносятся.</span>
            <span>Папка с проектами (для ревью)</span>
            <span style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input style={{ flex: 1 }} value={s.review?.reposDir || ''} onChange={(e) => setS({ ...s, review: { ...s.review, reposDir: e.target.value } })} />
              <button className="small" onClick={async () => { const d = await api.pickFolder(); if (d) setS({ ...s, review: { ...s.review, reposDir: d } }); }}>…</button>
            </span>
            <span />
            <span className="xs muted">Здесь ищется клон репозитория MR, если его нет в проектах выше. Не нашёлся — репозиторий клонируется во временную папку и удаляется после ревью.</span>
            <span>Папка для worktree ревью</span>
            <span style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input style={{ flex: 1 }} value={s.review?.worktreesDir || ''} placeholder="в клоне: .claude\worktrees" onChange={(e) => setS({ ...s, review: { ...s.review, worktreesDir: e.target.value } })} />
              <button className="small" onClick={async () => { const d = await api.pickFolder(); if (d) setS({ ...s, review: { ...s.review, worktreesDir: d } }); }}>…</button>
            </span>
            <span />
            <span className="xs muted">Пусто — как в /mr-review: внутри клона, в .claude\worktrees\mr-review-&lt;номер&gt;. Указана папка — worktree ревью создаётся в ней: mr-review-&lt;проект&gt;-&lt;номер&gt;. Уже созданные worktree не переносятся.</span>
            <span>Замечания ревью</span>
            <span><input type="checkbox" checked={!!s.review?.askFindings} onChange={(e) => setS({ ...s, review: { ...s.review, askFindings: e.target.checked } })} /> <span className="muted small">не публиковать сразу — присылать мне на решение</span></span>
            <span />
            <span className="xs muted">Новые замечания ревью чужого MR приходят карточкой в чат: отмечаешь, какие опубликовать, остальные не уходят в GitLab. Перепроверка прежних тредов (резолв исправленных, ответ на неисправленные) идёт как раньше. Без галочки так бывает только с третьего раунда на MR. Саморевью своего MR публикуется как раньше.</span>
            <span>Вики HQ (hq-llm-wiki)</span>
            <span style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input type="checkbox" title="Использовать вики в разработке" checked={s.wiki?.enabled !== false} onChange={(e) => setS({ ...s, wiki: { ...s.wiki, enabled: e.target.checked } })} />
              <input style={{ flex: 1 }} value={s.wiki?.path || ''} placeholder="папка с проектами\hq-llm-wiki" disabled={s.wiki?.enabled === false} onChange={(e) => setS({ ...s, wiki: { ...s.wiki, path: e.target.value } })} />
              <button className="small" disabled={s.wiki?.enabled === false} onClick={async () => { const d = await api.pickFolder(); if (d) setS({ ...s, wiki: { ...s.wiki, path: d } }); }}>…</button>
            </span>
            <span />
            <span className="xs muted">
              <label><input type="checkbox" disabled={s.wiki?.enabled === false} checked={!!s.wiki?.push} onChange={(e) => setS({ ...s, wiki: { ...s.wiki, push: e.target.checked } })} /> пушить след задачи в main вики</label>
              <br />Агент разработки берёт правила фреймворка (CLAUDE.md, .agents) и знания из вики, а после MR пишет страницу задачи и строку в ваш tasks_&lt;email&gt;.md и коммитит только их в main вики. Без галочки коммит остаётся локальным — запушьте сами. Пусто — ищется hq-llm-wiki в папке с проектами.
            </span>
            <span>Команда claude</span><input value={s.dev.claudePath} onChange={(e) => set('dev.claudePath', e.target.value)} />
            <span>Модель и усилие</span>
            <span><ModelPicker model={s.dev.model} effort={s.dev.effort || ''} onModel={(v) => set('dev.model', v)} onEffort={(v) => set('dev.effort', v)} /></span>
            <span>Модель для конфликтов</span>
            <span><ModelPicker model={s.dev.conflictModel ?? 'sonnet'} effort={s.dev.conflictEffort ?? 'medium'} onModel={(v) => set('dev.conflictModel', v)} onEffort={(v) => set('dev.conflictEffort', v)} /></span>
            <span />
            <span className="xs muted">«Разрешить конфликт» запускает новую короткую сессию на этой модели, а не продолжает дорогую сессию разработки.</span>
            <span>Модель для пересказа задач</span><input value={s.dev.summaryModel} placeholder="haiku" onChange={(e) => set('dev.summaryModel', e.target.value)} />
            <span>Режим разрешений</span>
            <span>
              <select value={s.dev.permissionMode} onChange={(e) => set('dev.permissionMode', e.target.value)}>
                <option value="acceptEdits">acceptEdits — правки файлов + команды из списка ниже и из Claude Code</option>
                <option value="auto">auto — Claude сам решает, что безопасно</option>
                <option value="">как в Claude Code — режим из ~/.claude/settings.json</option>
                <option value="bypassPermissions">bypassPermissions — без ограничений</option>
              </select>
              {s.dev.permissionMode === '' && <div className="xs warn">Если в Claude Code режим «спрашивать», агенту будут отказывать в правке файлов: окна подтверждения у него нет.</div>}
              {s.dev.permissionMode === 'bypassPermissions' && <div className="xs warn">Агент сможет выполнять любые команды без подтверждения.</div>}
            </span>
            <span>Разрешённые команды</span><textarea rows="2" value={s.dev.allowedTools} onChange={(e) => set('dev.allowedTools', e.target.value)} />
            <span>Доп. указания агенту</span><textarea rows="3" value={s.dev.extraInstructions} placeholder="Например: тесты пишем на xUnit в hq.tests, стиль коммитов…" onChange={(e) => set('dev.extraInstructions', e.target.value)} />
            <span>Обновлять доску, мин</span><input type="number" min="1" style={{ width: 80 }} value={s.pollMinutes} onChange={(e) => set('pollMinutes', Number(e.target.value))} />
            <span>Уведомления Windows</span>
            <span>
              <button className="small" onClick={() => check('notify', async () => { await api.testNotification(); return 'отправлено — должно появиться в углу экрана'; })}>Проверить уведомления</button>
              {' '}<span className="small">{checks.notify}</span>
              <div className="xs muted">Не появилось — проверь Параметры Windows → Система → Уведомления: ThreadWork и режим «Не беспокоить».</div>
            </span>
          </div>
        </fieldset>
        <button className="primary" onClick={save}>Сохранить</button> <span className="ok small">{saved}</span>
      </div>
    </div>
  );
}

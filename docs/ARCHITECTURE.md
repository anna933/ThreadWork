# Как устроен ThreadWork

## Процессы

- **Главный процесс** (`electron/main.cjs`) — окно, single-instance lock, опрос источников, IPC, уведомления Windows, значок с числом ожидающих ответа запусков (`setOverlayIcon` + `flashFrame`).
- **Preload** (`electron/preload.cjs`) — узкий API `window.api` для интерфейса (contextIsolation + sandbox, Node в рендерере недоступен).
- **Интерфейс** (`src/`) — React 18 + Vite. Вкладки: Доска, Ревью, Разработка (чат с агентом), Дейлик, Время, Настройки.

## Модули главного процесса

| Файл | Назначение |
|---|---|
| `store.cjs` | Настройки (`settings.json`) с умолчаниями, секреты через `safeStorage` (DPAPI), JSON-состояние |
| `jira.cjs` | Jira REST: доска и спринт (agile API), поиск `/rest/api/3/search/jql` с `nextPageToken`, задача, переходы, ворклоги, changelog, комментарий к задаче (`addComment`, только для плана); `moveToInProgress`; компоненты проекта (`projectComponents`, кэш на час) и их добавление в задачу (`updateComponents`) |
| `gitlab.cjs` | Всё через `glab api`: MR задач, MR, где я ревьюер, обсуждения, апрувы, события. Кэш обсуждений и последнего коммита MR по ключу `id:updated_at:user_notes_count:sha`; апрувы — отдельно, на каждом опросе (кэш 1 мин). Поиск MR по ключу (`search=`, лимит GitLab по частоте) — через `createKeyCache`: найденное 15 мин, пустое 30 мин, после отказа «too many times» пауза 2 мин; доска не ищет задачи со статусом new, очередь ревью сначала смотрит открытые MR группы и MR, где я ревьюер |
| `data.cjs` | Сборка данных для доски и ревью (`mrView`) |
| `logic.cjs` | Чистые функции со статусами и разбором — покрыты тестами |
| `devrunner.cjs` | Запуски Claude Code: разработка, конфликт, исправление замечаний, ревью, публикация решений |
| `prompt.cjs` | Тексты заданий для Claude |
| `planner.cjs` | Анализ Open-задач: волны для параллельной разработки, уровень, модель, вопросы |
| `summary.cjs` | Пересказ задачи RU/EN |
| `daily.cjs` | Отчёт для дейлика по расписанию |
| `usage.cjs` | Лимиты Claude через `claude -p "/usage"` |
| `slack.cjs` | Только отправка: `users.list` (кэш на час), `conversations.open` + `chat.postMessage` токеном пользователя (секрет `slackUserToken`). IPC `slack:recipients`, `slack:send`; выбранный получатель запоминается в `slackUsers.json` по accountId Jira. Текст и условие кнопки — `src/slackmsg.mjs` |
| `timelog.cjs` | Накопление фактического времени Claude по задаче, дате и виду работы (`claudeTime.json`) |
| `tempo.cjs` | Tempo REST API v4: атрибут «Claude AI …», создание ворклогов |

## Опрос

Доска и ревью — раз в N минут (настройка), проверка расписания дейлика — раз в минуту, лимиты Claude — раз в 5 минут и после каждого запуска.

## Статусы MR

**Мой MR** (`authorThreads`): треды людей делятся на «ждут меня» (последнее слово не моё), «ждут ревьюера» (я ответила, тред не решён), решённые. Треды ботов считаются отдельно. Заметки `mr-review Summary` от ревьюера — признак проведённого ревью, а не вопрос. Апрув нужен на любой MR: пока апрува нет, статус «ждёт апрува», даже если правила GitLab апрув не требуют. Замечания своего саморевью делятся на неотвеченные и отвеченные, но не решённые.

**Чужой MR, где я ревьюер** (`myReview`): не смотрела → автор ответил → новые коммиты после моего ревью → решено без апрува → ждём автора → апрувнуто. Время коммитов приводится к UTC (`utc()`), иначе сравнение строк с разными смещениями врёт.

## Запуски Claude Code

Claude запускается как `claude -p --output-format stream-json --verbose` с `--allowedTools` (добавка к `permissions.allow` из `~/.claude/settings.json`), `--permission-mode` из Настроек (по умолчанию `acceptEdits`; пусто — флаг не передаётся и действует `defaultMode` пользователя, `permissionArgs`), `--model`, `--append-system-prompt`, `--add-dir`; продолжение — `--resume <session>`. На Windows — через `shell: true` с ручным экранированием (`quoteCmdArg`), остановка — `taskkill /T /F`. Поток событий разбирается `parseStreamLine` и показывается в чате. Каждый вызов инструмента — запись `tool` с `id`, `name`, коротким `label` («Прочитал x.md»), `detail` (команда), `server` для MCP, `diff` для правок, `todos` для TodoWrite и `parent` для шагов субагента; результат — `toolres` (или `error`) с тем же `id` (`toolEntry`/`toolResultEntry` в `logic.cjs`). Лог запуска — до 2500 записей (`MAX_LOG`). В интерфейсе `src/chatview.mjs` (`buildChat`) склеивает вызов с результатом, шаги субагента — под его вызовом, собирает группы действий со сводкой (`groupSummary`) и карточку плана; `liveStatus` — текущее действие для строки «✻ …».

**Запросы разрешений.** `electron/permbroker.cjs` при старте `DevRunner` поднимает HTTP-сервер на 127.0.0.1 со случайным Bearer-токеном. `spawnClaude` (если режим не bypassPermissions) пишет `userData/permissions/<id[-tag]>.json` (`permissionMcpConfig` в `logic.cjs`) и передаёт `--mcp-config` и `--permission-prompt-tool mcp__threadwork__approve`. Сервер MCP — `electron/permmcp.cjs` (stdio JSON-RPC без зависимостей, запускается тем же exe с `ELECTRON_RUN_AS_NODE=1`; в сборке — из `app.asar.unpacked`, `asarUnpack`). На вызов `approve` он POST-ит `{runId, tag, toolName, input}` брокеру и держит ответ. `askPermission` сначала разрешает правку файла задачи в `.claude/tasks/` папок запуска (`isTaskFileEdit`, папки — `r.permRoots`, их собирает `spawnClaude`: cwd и worktree репозиториев), потом проверяет `r.permAllow` (`permissionAllowed`), иначе кладёт запрос в `r.permissionAsks` (state `ask`), шлёт событие `permission` (уведомление, бейдж) и ждёт `dev:permission` → `decidePermission` (`allowed`/`always`/`denied`; `always` добавляет `permissionRule`). Ответ Claude — `permissionReply`. При завершении процесса и при загрузке запросы `ask` становятся `expired`. Интерфейс — `PermissionAsks` в `ui.jsx`, счётчики учитывают `pendingPermissions`.

Запуски не ограничены по количеству: все поставленные стартуют сразу.

### Разработка

0. Все задания по задаче идут в одном запуске `id = KEY` (`taskRun`): план, линии, конфликты, замечания, саморевью. Задание при занятом агенте — в `r.queue`, следующее берёт `nextQueued` после `finish` (если запуск не упал и Claude не ждёт ответа). Сессия одна; рабочая папка (`r.cwd`) задаётся первым заданием и дальше не меняется (`--resume` привязан к папке), worktree других линий — через `--add-dir`. Саморевью (`executeReview`/`executePublish`) запоминает сессию задачи в `r.heldSession`, ревью идёт своими сессиями в клонах (`tag`, `ownSession = false`), `releaseSession` возвращает сессию задачи. Старые `KEY@line`/`KEY@plan`/саморевью сливает `mergeTaskRuns` (logic.cjs) при старте `DevRunner`.
1. Для каждой линии создаётся папка `worktreesDir/KEY/line` (`lineRoot`) и в ней `<repo>` — worktree с веткой `KEY-line` от базовой ветки. При `dev.worktreesInClone` worktree создаётся в клоне: `<клон>/.claude/worktrees/KEY-line` (`devWorktreePath`); путь даётся агенту в промпте, а все worktree вне рабочей папки передаются через `--add-dir`. Если найдена вики hq-llm-wiki (`wikiFor` → `resolveWikiDir`), её папка сохраняется в `r.wikiDir` и тоже передаётся через `--add-dir` всем сессиям запуска, а в промпт добавляется `wikiSection` (правила из вики, след задачи, коммит в `main` вики, пуш по `wiki.push`). Ветка основного клона не меняется. Если MR ветки уже смержен, `freeTaskBranch` (logic.cjs, MR — `mrsOfBranch`) даёт следующую — `KEY-line-2`, `-3`… от свежего origin; worktree — рядом (`<repo>-2`), прошлый хранится в `r.formerRepos` и удаляется вместе с запуском; `formerBranch` собирает данные для раздела промпта `reopenedSection` (он есть и в плане); кто переоткрыл и комментарий с причиной — `reopenInfo` по истории Jira. Линию предлагает `suggestLine` (`suggestDevLine` в logic.cjs), окно запуска получает её через `dev:suggestLine`.
2. Если задача в Jira в статусе категории «new», она переводится в «В работе».
3. Claude получает задание из `taskPrompt`: тикет, рабочие папки, ответы на вопросы анализа, выбранную модель, утверждённый план задачи (`planSection`) и текст skill `threadwork-develop`. План находит `findPlan(key)`: чат задачи `KEY` или комментарий ThreadWork в Jira (`findJiraPlan`), выбор — `pickTaskPlan`. `dev:startTask` без плана бросает ошибку; окно запуска заранее спрашивает `dev:findPlan`.
4. Skill: проверка готовности → разведка → план (уровень L0–L4, модель на фазу) → фазы с коммитами → проверка качества (сборка, тесты) → тестирование по критериям приёмки → pre-PR матрица → push и `glab mr create`.
5. Промпт содержит компоненты Jira проекта (`componentsSection`); агент заканчивает отчёт строкой `COMPONENTS: …`. После запуска с запушенной веткой (и после «Push и MR») `ensureComponents` ставит их в задачу: из отчёта (`parseComponents`), иначе, если у задачи их нет, — подбор `summary.runClaude` по `git diff --name-only`; что добавить и снять — `planComponents`.
6. Если чего-то не хватает, агент пишет строки `QUESTION: …` и останавливается. Приложение показывает уведомление и значок; ответ продолжает ту же сессию.

### Ревью

- `/mr-review` берётся из `origin/hq` (`git show`), чтобы всегда быть актуальным.
- Репозиторий MR ищется среди проектов и в папке клонов; если не найден — временный клон, удаляемый после ревью. Worktree ревью не удаляется никогда (удаляет пользователь). Где он создаётся: `review.worktreesDir` пусто — `.claude/worktrees/mr-review-<iid>` в клоне, как велит команда; задано — `<папка>/mr-review-<проект>-<iid>` (`reviewWorktreePath`), агенту это передаётся разделом перед текстом команды (`reviewWorktreeSection`), папка добавляется через `--add-dir`.
- Модель и усилие ревью передаются как `--model` / `--effort`.
- Ревью всех MR задачи идут параллельно; MR, которые уже апрувнуты или не требуют действий, пропускаются.
- Один MR у нескольких задач: `r.reviewUrls` — MR текущего задания ревью, по ним и по вопросам с тем же `sha` `splitSharedReviews` (logic.cjs) не даёт запустить второе ревью; `reviewRunFor` (`src/mrlinks.mjs`) показывает на карточке чат другой задачи. `closeApprovalAsks` закрывает вопрос об апруве во всех запусках.
- Повторное ревью перепроверяет мои прежние треды: исправленные резолвит, по неисправленным отвечает, ищет новые замечания.
- **С третьего раунда** (у меня уже ≥2 заметок `mr-review Summary` на MR) новые замечания не публикуются, а возвращаются JSON-блоком (`parseFindings`) и показываются в чате с галочками. Решение продолжает ту же сессию: публикуются только отмеченные, затем Summary и merge gate.
- Вопрос «Ставить апрув?» — только если `approvalBlockers` (logic.cjs) пуст: нет моих открытых тредов, открытых critical/major коллег, critical/major в последнем моём Summary или в отчёте агента (`severityCounts`), вердикта «request changes». Иначе `approvalAsks` получает запись `state: 'blocked'` с причинами. Апрув ставится только после «Да».
- Каждая сессия ревью MR запоминается в `r.reviewSessions` (`ref`, `sessionId`, `cwd`). После ревью нескольких MR сессия чата — MR с блокером, иначе с вопросом об апруве, иначе первый; `dev:reviewSession` переключает её (`selectReviewSession`), «Нет» на апрув — тоже. Сообщения чата в линии ревью идут с `REVIEW_TOOLS` поверх разрешений пользователя из Claude Code.
- Саморевью своих MR — тот же `/mr-review`.

### План задачи

`startPlan(key)` → задание `plan` в чате задачи `KEY` (`job.kind = 'plan'`), папка кода `worktreesDir/KEY/plan` без worktree. `execute`: `jira.getIssue`, `planWorkspace` (пути клонов проекта через `resolveRepoPath`, проект не обязателен), `wikiFor`, `prompts.planPrompt`. Для линии `plan` `spawnClaude` получает `permissionMode: default`, `PLAN_TOOLS` и `--add-dir` на клоны — так же и при ответах в чате. `finish` → `handlePlan`: `extractTaskPlan(report)`; без вопросов `planAsk.state = 'ask'` (с вопросами — `draft`); по кнопке в чате `publishPlan` → `jira.addComment(markdownToJiraWiki(text))`, состояние `published` с `url`. Сам приложение план не публикует. IPC `dev:startPlan`, `dev:publishPlan`; интерфейс — `PlanButton` (Board), `PlanAsk` (ui), счётчик ожидающих учитывает `planAsk.state === 'ask'`.

### Исправление замечаний и конфликты

Выбранные треды ревьюеров отдаются Claude в сессии разработки этой задачи (`reviewFixPrompt`): исправить, прогнать тесты, запушить, ответить в тредах. Если у MR ещё и конфликт, первым шагом идёт merge целевой ветки.

Отдельный «Разрешить конфликт» — задание `conflict` в сессии задачи с `conflictPrompt`; `dev.conflictModel` / `dev.conflictEffort` — только если сессии ещё нет.

Репозиторий MR: `repoForMr` ищет его в Настройки → Проекты, затем среди сабмодулей описанных репозиториев (`submoduleRepo`), затем среди клонов в папке с проектами (`findClone`, `review.reposDir` — как у ревью; линия и база = целевая ветка MR); `resolveRepoPath` находит локальный клон сабмодуля по `.gitmodules`.

Правила тредов (кого резолвить, кому только отвечать) — в [DECISIONS.md](DECISIONS.md).

## Время Claude → Tempo

Каждый запуск `claude` в `devrunner` идёт через `createActivityClock`: основной вид — review (ревью, публикация) или development; у новой задачи время до первого Edit/Write — research; время Bash-команд с тестами (`isTestCommand`) переносится в testing. Анализ Open-задач (`planner`) — research поровну на задачи. Итог копится в `timelog` по ключу `задача|дата|вид`. В Tempo уходит только по кнопке на вкладке «Время» (`time:log`): `POST /worklogs` с `issueId` из Jira, `authorAccountId` = я и `attributes: [{ key, value }]` из `matchClaudeAttribute`. Списанная строка переезжает в историю.

День до нормы: `time:day(date, keys)` → норма из `tempo.daySchedule` (`/user-schedule/{accountId}`, иначе `tempo.dayHours`), мои записи за день `tempo.myWorklogs` (`/worklogs/user/{accountId}`), оценка и списанное задач из Jira (`timetracking`). Раскладку считает `planDayFill` (`src/timemath.mjs`) в интерфейсе с учётом правок минут; добивка уходит через `time:log` с видом работы строки (`attr:<значение>`), без видов в Tempo — `activity: 'fill'`, `POST /worklogs` без атрибута. `time:owners` тоже отдаёт `est`/`spent` — для подсветки «за оценкой» (`overEstimateMin`).

## Модели, усилие, лимиты

- `cc:models` → `modelCatalog(~/.claude.json, ~/.claude/settings.json)` — список моделей для меню.
- Усилие сессии: `lastEffort` из файла сессии, иначе `effortFor`.
- Лимиты: `usage.cjs` → `claude -p "/usage" --output-format json` → `parseUsage`.

## Тесты

`npm test` — `node --test` по `test/**/*.test.cjs`: статусы MR, разбор потока Claude, вопросы, план, замечания, часовые пояса дейлика, промпты.

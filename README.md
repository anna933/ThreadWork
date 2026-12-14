# ThreadWork

Десктоп-приложение (Electron + React) для ежедневной работы разработчика с **Jira** и **GitLab**, где рутину берёт на себя **Claude Code**:

- доска текущего спринта: задачи, прогресс по времени, MR и статус ревью по каждому;
- разработка задачи «одной кнопкой»: Claude проходит путь от проверки готовности до MR, задачи идут параллельно, каждая в своих git worktree;
- ревью чужих MR через `/mr-review`, повторное ревью с перепроверкой своих замечаний, апрув только после твоего «Да»;
- исправление замечаний ревьюеров в той же сессии, где шла разработка;
- лента упоминаний из Slack и GitLab todo, ежедневный отчёт для дейлика, лимиты Claude.

Подробно о том, как всё устроено, — в [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Сценарии работы — в [docs/USER_GUIDE.md](docs/USER_GUIDE.md).

## Требования

- Windows 10/11 (приложение использует DPAPI, `taskkill`, уведомления Windows).
- Node.js 20+.
- [`glab`](https://gitlab.com/gitlab-org/cli), авторизованный на своём GitLab (`glab auth login --hostname <host>`).
- [Claude Code](https://docs.anthropic.com/claude-code) (`claude` в PATH), с выполненным входом.
- Git; для задач на .NET — MSBuild / `dotnet` / `vstest.console.exe`.

## Запуск

```powershell
npm install
npm start          # собрать интерфейс и открыть приложение
npm run dev        # режим разработки с горячей перезагрузкой
npm test           # тесты логики (node --test)
npm run dist       # установщик release\ThreadWork Setup <версия>.exe
npm run icon       # перерисовать значок build\icon.png
```

В PowerShell с запретом скриптов вызывай `npm.cmd` / `npx.cmd` вместо `npm` / `npx`.

## Первая настройка (вкладка «Настройки»)

1. **Jira** — адрес, email и API-токен (id.atlassian.com → Security → API tokens), id доски. Токен хранится зашифрованным (Windows DPAPI через `safeStorage`), в `settings.json` его нет.
2. **GitLab** — хост и группа; запросы идут через уже авторизованный `glab`. Боты (например, `GitLabDuo`) учитываются отдельно от людей.
3. **Slack** (по желанию) — пользовательский токен `xoxp-…` с правом `search:read`.
4. **Проекты** — для каждого Jira-проекта: линии (например, `hq` / `dev`), шаблон ветки `{key}-{line}`, репозитории с путями к локальным клонам и базовыми ветками по линиям.
5. **Claude Code** — папка для worktree, команда `claude`, модель разработки, модель для пересказов, режим разрешений, разрешённые команды, папка с клонами для ревью чужих репозиториев.
6. **Оформление** — тема (системная / светлая / тёмная) и род для формулировок (м/ж).
7. **Отчёт для дейлика** — время и часовой пояс (по умолчанию 07:00 EST, `Etc/GMT+5`), только будни.

Значения по умолчанию в `electron/store.cjs` настроены под конкретную команду (адреса Jira/GitLab, id доски, поля ревьюеров) — поменяй их под себя.

## Skill для разработки

`skills/threadwork-develop/SKILL.md` — skill Claude Code, по которому идёт разработка задачи. Приложение берёт его из `~/.claude/skills/threadwork-develop/`, а если там нет — из копии, вшитой в сборку. Чтобы пользоваться им и вручную (`/threadwork-develop NHQ-1234`), скопируй папку в `~/.claude/skills/`.

## Где лежат данные

`%APPDATA%\ThreadWork\` — `settings.json`, зашифрованные токены, состояние запусков, кэш, отчёты дейлика.

## Структура

```
electron/   главный процесс: IPC, опрос Jira/GitLab/Slack, запуск Claude, уведомления
src/        интерфейс на React
skills/     skill threadwork-develop
test/       тесты чистой логики (electron/logic.cjs, промпты)
scripts/    генерация значка
docs/       документация
```

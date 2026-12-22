# Агент разбора инцидентов

[![hexlet-check](https://github.com/PETERSBURG-1/agent-engineering-project-453/actions/workflows/hexlet-check.yml/badge.svg)](https://github.com/PETERSBURG-1/agent-engineering-project-453/actions)

Workflow на официальном OpenAI Agents SDK (TypeScript): принимает событие об ошибке приложения, расследует его через инструменты, проверяет формат отчёта и публикует issue в GitHub. В режиме `repair` (следующие шаги) агент также вносит фикс и открывает PR.

Учебный проект Хекслета: https://ru.hexlet.io/programs/agent-engineering

## Стек

- TypeScript, Node.js 26, pnpm
- `@openai/agents` (официальный OpenAI Agents SDK)
- HTTP/JSON сервис по контракту `docs/contracts.md`

## Установка

```bash
git clone https://github.com/PETERSBURG-1/agent-engineering-project-453.git
cd agent-engineering-project-453
make setup
```

`make setup` устанавливает зависимости и собирает TypeScript.

## Запуск сервиса

```bash
make start
```

Сервис слушает `HOST` (по умолчанию `0.0.0.0`) и `PORT` (по умолчанию `8080`).

Проверка готовности:

```bash
curl -s http://localhost:8080/health
```

## Переменные окружения

Секреты передаются только через окружение процесса (не в репозиторий, не в `.env` в git, не в приложение/Compose/Actions).

- `OPENAI_API_KEY` — ключ модели для `model.provider=openai` (live-режим).
- `MODEL_API_KEY` / `MODEL_BASE_URL` — для совместимого Chat Completions провайдера (`model.provider=compatible`).
- `GITHUB_TOKEN` (или `GH_TOKEN`) — токен GitHub для публикации issue/PR. Нужен только компоненту публикации; в данные модели не передаётся.
- `APP_PNPM_STORE` — путь к pnpm store зависимостей `incident-lab` (в Dockerfile уже задан `/opt/incident-pnpm-store`).

Пример (PowerShell, токен из файла вне репозитория):

```powershell
$env:GITHUB_TOKEN = (Get-Content "$env:USERPROFILE\.config\incident-lab\github-token.txt" -Raw).Trim()
$env:OPENAI_API_KEY = "<your-openai-api-key>"
```

## Использование (шаг 1: investigate -> GitHub issue)

1. Запустите сервис (`make start`) в терминале с заданными `GITHUB_TOKEN` и ключом модели.
2. Выполните одну команду:

```bash
make investigate-once
```

Она читает настоящее событие из `../incident-lab/var/events.jsonl`, проверяет, что `event.release` совпадает с SHA приложения, подготавливает входной JSON (`examples/run-input.json` как образец) и отправляет `run` с `phase: "investigate"`. Переменные `APP_DIR`, `EVENT_ID`, `APP_REF`, `MODEL_ID`, `MODEL_PROVIDER` позволяют выбрать другое приложение/событие/модель.

Для произвольного подготовленного JSON:

```bash
make investigate INPUT=examples/run-input.json
```

### Полный проход (шаг 2: fix + regression test + PR)

```bash
make repair-once
```

Подготовка (`scripts/prepare-input.mjs`) добавляет к скриптовым ответам вызовы `write_file` с эталонным исправлением из `scripts/fixtures/search-fix/`. Сервис выполняет все проверки контракта: регрессионный тест падает на исходной версии, тесты и линтер кандидата проходят, независимая проверка поведения проходит, затем создаётся коммит, issue и PR с ожиданием CI. Для live-модели те же шаги выполняет настоящая модель.

или напрямую:

```bash
curl -s http://localhost:8080/check \
  -H 'content-type: application/json' \
  -d @examples/run-input.json
```

Для шага 1 используется `phase: "investigate"`: агент читает событие/код (`read_event`, `read_file`), формирует отчёт со ссылками на evidence, затем создаёт issue в репозитории приложения. В issue включается `incidentKey` для повторного запуска.

`model.provider=scripted` используется для детерминированных тестов (`mode=mock`) и проходит через тот же SDK Runner и инструменты. Реальная модель — `mode=live`.

## Проверки

```bash
make lint
make test
```

## Структура

- `src/server.ts` — HTTP API (`/check`, `/health`)
- `src/agent.ts` — агент на OpenAI Agents SDK (Runner + tools + scripted/live model)
- `src/toolops.ts` — инструменты агента (read_event/list_files/read_file/write_file/run_checks/verify_app)
- `src/ingest.ts` — группировка событий в инциденты
- `src/github.ts` — публикация issue/PR (токен только здесь)
- `src/run.ts` — оркестрация фаз investigate/repair/ci
- `docs/contracts.md` — контракт автопроверки

## Контракт

Автопроверка вызывает `POST /check` по контракту `docs/contracts.md`. Адаптер использует тот же код, что и обычный запуск.

---

<details>
<summary>Автоматические тесты Хекслета</summary>

Тесты запускаются на каждый коммит. За запуск отвечает файл `.github/workflows/hexlet-check.yml` — не удаляйте и не переименовывайте ни его, ни репозиторий.

</details>

## О Хекслете

[Хекслет](https://ru.hexlet.io/) — школа программирования: авторские программы обучения с практикой, поддержкой наставников и реальными проектами, которые остаются в резюме. Этот репозиторий — один из таких проектов.

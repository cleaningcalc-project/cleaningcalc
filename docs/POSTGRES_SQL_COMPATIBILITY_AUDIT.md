# Статический аудит SQL для PostgreSQL-переноса

Дата аудита: 2026-12-01  
Ветка: `ru-postgres-migration-plan`  
Статус: статический аудит исходников; фактическая схема D1 ещё не выгружена. Production и Cloudflare Preview не изменялись.

## Объём

Просмотрены все текущие runtime SQL-вызовы в `functions/api/**` и общих модулях `functions/_lib/{auth,permissions}.js`, а также миграции SQLite 0001–0009, существующий PostgreSQL adapter и его unit tests. Проверка охватывает API аутентификации, приглашений, компаний, клиентов, расчётов, заказов, команды, настроек и health endpoint.

Это ручной статический аудит прочитанных файлов, а не автоматически сгенерированный AST-отчёт. Перед подключением адаптера нужен повторный автоматический scan всего runtime-кода.

## 1. SQL-конструкции, обнаруженные в runtime

| Конструкция | Где используется | Состояние адаптера |
|---|---|---|
| Позиционные параметры `?` | Все API-модули | Преобразуются в `$1…$n`; parser учитывает одинарные/двойные кавычки и SQL-комментарии |
| `strftime('%Y-%m-%dT%H:%M:%fZ','now')` | Сессии, аудит, приглашения, настройки, клиенты, заказы | Преобразуется в `CURRENT_TIMESTAMP` |
| `strftime(...,'now','+N days')` | Создание сессий | Преобразуется в `CURRENT_TIMESTAMP + INTERVAL 'N days'` |
| `unixepoch()` | Rate limiting | Преобразуется в epoch seconds через `EXTRACT(EPOCH...)` |
| `COLLATE NOCASE` | Email lookup и сортировка имён | Удаляется; безопасность email зависит от lowercase при записи и unique index по нормализованному email |
| `ON CONFLICT ... DO UPDATE` | Rate limits, company settings, membership | Синтаксис PostgreSQL в целом совместим; уникальные ограничения и типы должны совпасть |
| `INSERT ... SELECT ... WHERE EXISTS` | Принятие приглашений, audit | Синтаксис поддерживается PostgreSQL; конкурентная атомарность должна проверяться интеграционными тестами |
| `CASE`, `EXISTS`, подзапросы, JOIN, LIMIT, ORDER BY | Разные API | Переносимы при совпадении схемы и типов |
| `RETURNING` | В просмотренных runtime-запросах не используется | Для надёжного потребления одноразовых токенов рекомендуется внедрить в PostgreSQL-реализацию |

## 2. Блокирующие SQLite-зависимости

### 2.1 Health endpoint не совместим с PostgreSQL

`functions/api/health.js` напрямую выполняет:

- `SELECT name FROM sqlite_master WHERE type='table'`
- `PRAGMA table_info(...)`

Это не поддерживается PostgreSQL и не исправляется текущим SQL adapter. Для целевого Node.js runtime нужен отдельный health implementation с чтением `information_schema.tables`, `information_schema.columns`, `pg_indexes` и проверкой ожидаемой схемы.

### 2.2 SQLite миграции нельзя исполнять через текущий адаптер

Миграции содержат `PRAGMA foreign_keys`, `CREATE TABLE IF NOT EXISTS`, SQLite-специфичные defaults и выражения, а миграция 0008 использует `typeof(window_started_at)` и `unixepoch(window_started_at)`. Текущий adapter не является миграционным конвертером. Нужен отдельный канонический PostgreSQL baseline и отдельные PostgreSQL migrations.

### 2.3 Типы дат и времени требуют явного решения

SQLite хранит большую часть временных значений как TEXT, а rate limit window — как INTEGER epoch. В PostgreSQL нужно выбрать типы согласованно:

- абсолютные моменты времени (создание, истечение сессий, токены, аудит) — предпочтительно `timestamptz`;
- `auth_rate_limits.window_started_at` — `bigint` epoch seconds либо единый timestamp-тип с переписанным запросом;
- `orders.scheduled_at` приходит как локальное время без timezone offset. Нельзя автоматически трактовать его как UTC. Для пилота следует сохранить семантику локального времени и отдельно хранить/применять timezone компании, либо изменить API-контракт с явным offset.

Проверить сравнения TEXT↔timestamp и формат значений, возвращаемых API. Текущий adapter просто подставляет SQL-выражения и не решает эту проблему типов.

## 3. Семантические и транзакционные риски

1. **Email case-insensitivity.** В регистрациях, приглашениях и клиентских записях email приводится к lowercase. В PostgreSQL закрепить это ограничением/индексом `UNIQUE (lower(email))` или типом `citext`; перед импортом нормализовать и проверить дубликаты. Простое удаление `COLLATE NOCASE` без такого ограничения небезопасно.
2. **Rate limiting.** Upsert должен оставаться атомарным при параллельных запросах. Нужен PostgreSQL integration test с одновременными попытками на один rate key.
3. **Одноразовые приглашения и password reset.** Текущий код читает токен, а затем выполняет несколько команд в batch. В PostgreSQL обеспечить единственное успешное потребление токена при двух конкурентных запросах; использовать условный `UPDATE ... WHERE ... RETURNING` или row lock в транзакции.
4. **Batch и row counts.** Адаптер возвращает `rowCount` как D1 `meta.changes`. Проверить все места, где API принимает решение по `meta.changes`, на эквивалентность D1 и PostgreSQL.
5. **Constraint error mapping.** Сейчас нормализуется только уникальное ограничение email пользователя. Нужны имена и mapping остальных unique/FK/check ограничений, на которые завязаны HTTP-ответы.
6. **Foreign keys.** PostgreSQL проверяет внешние ключи всегда; SQLite поведение зависит от включения foreign_keys. Перед переносом сверить фактические FK и данные, иначе импорт может завершиться ошибками либо изменить поведение удаления.
7. **Audit log.** В некоторых API audit insert выполняется после основной записи отдельным запросом. Решить, какие бизнес-операции требуют атомарной записи audit log, и при необходимости объединить их в транзакции.

## 4. Особые расхождения схемы, которые нельзя решить только SQL-переводом

- В репозитории есть два конкурирующих baseline-файла 0001.
- Legacy `users.status` допускает `active/blocked`, SaaS baseline — `active/invited/disabled`; migration 0007 users не пересоздаёт.
- Legacy и SaaS baseline отличаются nullability и внешними ключами, в том числе для `invitations.invited_by`, `quotes.created_by`, `audit_logs`.
- Migration 0007 перестраивает `company_members`, `invitations` и `orders`, меняя роли и связь `orders.assigned_to`.
- Migration 0008 перестраивает rate-limit таблицу и преобразует legacy время.
- `docs/SQL_SETUP_ALL.sql` не является точной копией нумерованных миграций.

Подробные известные расхождения остаются в `docs/SCHEMA_RECONCILIATION_AUDIT.md`. Источником истины должна стать фактическая Preview D1 schema после read-only выгрузки.

## 5. Вывод по текущему адаптеру

Текущий adapter подходит только как изолированный эксперимент для ограниченного набора SQL-запросов. Его unit tests подтверждают placeholder translation, три выражения времени, удаление NOCASE, D1-подобные формы результатов, транзакционный batch и один error mapping. Они не подтверждают совместимость всего API и не являются доказательством работы с настоящим PostgreSQL.

До подключения API необходимо:

1. получить фактическую схему Preview D1: миграционная история, `sqlite_master`, `table_info`, `foreign_key_list`, `index_list`;
2. утвердить каноническую PostgreSQL-схему и временную семантику;
3. заменить SQLite health endpoint;
4. создать PostgreSQL migrations с проверкой constraints, indexes и FK;
5. добавить настоящий PostgreSQL service container в CI и прогнать все API integration tests;
6. добавить конкурентные тесты invitation/reset/rate limit;
7. только после успешных тестов проектировать отдельный Node.js staging.

До выполнения этих шагов не подключать adapter к API, не развёртывать PostgreSQL staging и не переключать production.


## 6. Повторный подсчёт по всем runtime JavaScript-файлам

Выполнен дополнительный подсчёт по полному списку из 24 JavaScript-файлов каталога `functions/` на текущем commit:

- `prepare(...)`: 73 вызова;
- `batch(...)`: 8 вызовов;
- 3 вхождения `ON CONFLICT`;
- 40 совпадений по сигнатурам SQLite-зависимостей из набора `sqlite_master`, `PRAGMA`, `COLLATE NOCASE`, `strftime`, `unixepoch`, `typeof`.

Последнее число — количество текстовых совпадений, а не количество уникальных SQL-запросов: часть совпадений повторяется в одном файле, а некоторые вызовы могут быть комментариями или строками. Оно используется как контрольный сигнал, не как доказательство несовместимости каждого найденного места.

Подсчёт уточняет прежнюю предварительную оценку в плане (68 prepare / 8 batch по ранее просмотренной выборке). Для следующих изменений ориентироваться на полный список runtime-файлов и повторять сканирование после правок.


## 7. Дополнительная сверка runtime SQL с фактической схемой Preview D1

При повторном просмотре всех 24 JavaScript-файлов каталога functions/ сопоставлены SQL-поля основных API с визуально подтверждённой схемой D1.

### 7.1. Quotes: API пока работает через legacy-поля

- POST /api/quotes записывает cleaning_type, area_m2, amount_rub, calculation_json.
- GET /api/quotes читает именно эти legacy-поля.
- Фактическая таблица quotes одновременно содержит нормализованные поля service_type, area, subtotal, total, currency, details_json и legacy-поля cleaning_type, area_m2, amount_rub, calculation_json.
- Черновой PostgreSQL baseline сохраняет обе группы колонок. Не удалять legacy-поля до отдельного изменения API и миграционного плана.
- Важно: запись через текущий endpoint не заполняет автоматически normalized area/subtotal/total/details_json; эти поля остаются на defaults/nullability из схемы. Не предполагать, что обе группы синхронизированы.

### 7.2. Orders: два представления суммы

- POST /api/orders записывает amount_rub, но не передаёт total; total получает DEFAULT 0.
- GET /api/orders отдаёт amount_rub, а не total.
- Черновая схема сохраняет оба поля. До изменения API и исторических данных нельзя удалять total или выводить из него сумму заказа без сверки.

### 7.3. Health endpoint

functions/api/health.js проверяет sqlite_master и PRAGMA table_info. Этот endpoint необходимо заменить отдельной PostgreSQL-реализацией до подключения приложения к PostgreSQL. Нельзя считать успешную работу adapter достаточной для health check.

### 7.4. One-time token concurrency

В reset password и invitation accept код сначала читает токен, затем выполняет несколько команд batch. В PostgreSQL нельзя переносить эту последовательность как есть. Потребление токена должно быть атомарной операцией с RETURNING и дальнейшие изменения должны зависеть от строки, реально возвращённой этой операцией. Добавить тесты двух одновременных запросов, где только один получает успех и только один меняет пароль/создаёт membership/session.

Дополнительное замечание для reset: текущая реализация строит usedAt один раз в приложении и использует его в EXISTS-предикатах последующих statements. Это не является надёжным маркером владения операцией при конкурентных запросах с совпадающим timestamp. Нужен отдельный security fix до production независимо от выбора PostgreSQL.

### 7.5. Границы текущих тестов

Новый GitHub Actions workflow запускает настоящий PostgreSQL 16 service, применяет draft schema и проверяет основные ограничения, FK delete behavior, case-insensitive unique email, конкурентное потребление reset token, а также D1-shaped adapter. Эти тесты повышают уверенность в DDL и адаптере, но пока не исполняют все API endpoints и не доказывают production readiness.


## 8. Обновление: backend-neutral health check — 2026-12-03

SQLite-зависимость health endpoint из раздела 2.1 устранена в исходниках ветки:

- `functions/api/health.js` больше не выполняет `sqlite_master` и `PRAGMA` напрямую; он вызывает `createDataAccess(env.DB).checkSchema(REQUIRED_COLUMNS)`.
- `functions/_lib/data-access.js` добавляет контракт `checkSchema`. Для штатного D1 используется SQLite metadata fallback; имена таблиц и столбцов валидируются до формирования PRAGMA.
- `functions/_lib/postgres-d1-adapter.js` реализует `inspectSchema()` через `information_schema.tables` и `information_schema.columns`.
- Проверка сохраняет обязательный список таблиц/столбцов health endpoint, а не сводится к простому `SELECT 1`.

Проверки GitHub Actions для commit `c72e5dc9f81608a18ee56f4c2242453c5bb34757`:
[workflow run 46984886717](https://github.com/cleaningcalc-project/cleaningcalc/actions/runs/46984886717) — **SUCCESS**. Успешны: JavaScript syntax check, полные API integration tests на локальной D1, data access contract tests, adapter unit tests и реальные PostgreSQL 16 schema integration tests. PostgreSQL integration test дополнительно проверяет успешную и отрицательную проверку обязательной схемы.

Это закрывает только несовместимость health endpoint. SQLite-миграции по-прежнему нельзя выполнять через adapter; PostgreSQL baseline/migrations, полная API parity, timestamp/timezone mapping, фактическая выгрузка Preview D1 и импорт данных остаются отдельными задачами. Adapter не подключён к API runtime, Preview или production.

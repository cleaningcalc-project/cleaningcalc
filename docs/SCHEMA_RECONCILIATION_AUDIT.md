# Аудит согласованности SQLite-схемы перед переносом

Статус: найденные расхождения в исходных миграциях. Это статический аудит файлов репозитория; фактическая структура действующей Preview D1 должна быть дополнительно сверена запросами к sqlite_master и PRAGMA table_info.

## 1. Два файла с одним номером 0001

В migrations присутствуют оба файла:

- 0001_initial.sql
- 0001_initial_saas_schema.sql

Оба создают значительную часть одинаковых таблиц через CREATE TABLE IF NOT EXISTS, но определения отличаются. При последовательном применении первый файл, создавший таблицу, определяет её исходную структуру; второй CREATE TABLE IF NOT EXISTS уже не изменяет существующую таблицу. Поэтому нельзя считать 0001_initial_saas_schema.sql действующим определением таблиц без проверки фактической истории D1 migrations.

Особенно заметные отличия:

- companies: первый baseline не содержит phone, city, timezone; SaaS baseline содержит их и CHECK для plan. Миграция 0007 добавляет phone/city/timezone, но не восстанавливает CHECK для plan.
- users: первый baseline допускает status active/blocked; SaaS baseline допускает active/invited/disabled. Миграция 0007 users не пересоздаёт. При применении первого файла первым CHECK останется legacy-вариант.
- company_members и invitations: legacy baseline допускает role executor; SaaS baseline использует cleaner. Миграция 0007 пересоздаёт эти таблицы и преобразует executor в cleaner.
- orders: legacy baseline ссылается assigned_to на users; миграция 0007 перестраивает orders и переводит assigned_to на company_members.

## 2. Документация SQL_SETUP_ALL.sql — не точный эквивалент миграций

Файл docs/SQL_SETUP_ALL.sql содержит итоговую схему для ручной установки, но его определения не полностью совпадают с numbered migrations. Примеры: допустимые значения users.status, обязательность/nullable некоторых ссылок, определения полей и CHECK constraints. Ручной SQL setup нельзя использовать как источник истины для PostgreSQL-переноса без сравнения с фактической Preview D1.

## 3. Ограничения текущей health-проверки

functions/api/health.js проверяет наличие ожидаемых таблиц и колонок. Успешный health status/schema ready подтверждает наличие этих объектов, но не доказывает совпадение всех типов, CHECK constraints, foreign keys, индексов, collations и фактического порядка применённых миграций.

## 4. Обязательное действие до PostgreSQL DDL

1. Получить из Preview D1 полную историю применённых миграций.
2. Выполнить SELECT name, sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY type,name.
3. Для каждой таблицы выполнить PRAGMA table_info(table_name), PRAGMA foreign_key_list(table_name), PRAGMA index_list(table_name).
4. Сравнить фактическую схему с миграциями 0001–0009 и docs/SQL_SETUP_ALL.sql.
5. Сформировать один канонический PostgreSQL baseline из фактической действующей схемы и утверждённых бизнес-правил; не переносить слепо оба файла 0001.
6. Добавить тест, который создаёт чистую БД с нуля и проверяет схему, ограничения, связи и индексы.

## 5. Production-риск

Это не доказывает, что текущий Preview сломан: API и существующие интеграционные тесты успешно проходят. Но это означает, что статическая документация не является достаточным основанием для проектирования PostgreSQL DDL. Сначала нужна фактическая сверка схемы D1; до этого перенос схемы нельзя считать безопасно спроектированным.

## 6. Частичная фактическая выгрузка Preview D1 (2026-12-01)

Получены скриншоты результата read-only запроса, разбивающего SQL из `sqlite_master` на фрагменты по 60 символов. По видимым последовательным фрагментам можно подтвердить следующие факты:

- `users`: `id` — TEXT PRIMARY KEY; `email` — TEXT NOT NULL COLLATE NOCASE UNIQUE; `password_hash` и `full_name` обязательны; `phone` nullable; `status` имеет DEFAULT 'active' и CHECK только для `active` и `blocked`; присутствуют `email_verified_at`, `last_login_at`, `created_at`, `updated_at`.
- `invitations`: `company_id` ссылается на `companies(id)` с ON DELETE CASCADE; `email` использует COLLATE NOCASE; CHECK роли допускает `admin`, `manager`, `cleaner`; `token_hash` UNIQUE; `invited_by` ссылается на `users(id)); видны `expires_at`, `accepted_at`, `created_at`.
- `orders`: `company_id` → `companies(id)` ON DELETE CASCADE; `customer_id` → `customers(id)` ON DELETE SET NULL; `quote_id` → `quotes(id)` ON DELETE SET NULL; `assigned_to` → `company_members(id)` ON DELETE SET NULL; `created_by` → `users(id)` ON DELETE SET NULL; есть `scheduled_at`, `address`, `service_type`, `details_json`, `total` с CHECK >= 0, статусный CHECK для new/scheduled/in_progress/completed/cancelled, `notes`, `amount_rub` с CHECK >= 0, `created_at`, `updated_at`.
- `quotes`: `company_id` → `companies(id)` ON DELETE CASCADE; `customer_id` и `created_by` → соответствующие таблицы с ON DELETE SET NULL; присутствуют `service_type`, `area` с CHECK >= 0, `rooms` и `bathrooms` с CHECK >= 0, `details_json`, `subtotal` и `total` с CHECK >= 0, `currency` DEFAULT 'RUB', статусный CHECK draft/sent/accepted/rejected/expired, `valid_until`, timestamps, `cleaning_type`, `area_m2`, `amount_rub`, `calculation_json`.
- `sessions`: `user_id` → `users(id)` ON DELETE CASCADE; `company_id` → `companies(id)` ON DELETE SET NULL; присутствуют уникальный token hash, expiry и timestamps.
- `password_reset_tokens`: `user_id` → `users(id)` ON DELETE CASCADE; `token_hash` UNIQUE; `expires_at`, `used_at`, `created_at`.

На скриншотах индексов также видны имена `idx_audit_company_created`, `idx_auth_rate_limits_updated`, `idx_customers_company`, `idx_customers_company_created`, `idx_invitations_company_email`, `idx_quotes_company`, `idx_quotes_company_created`, `idx_sessions_active_company`, `idx_sessions_user_expiry`, `idx_members_company_role`, `idx_members_user`, `idx_orders_assigned`, `idx_orders_company_status`, `idx_password_reset_expiry`, `idx_password_reset_user_created`, а также SQLite autoindexes. Сами выражения некоторых индексов на скриншотах обрезаны, поэтому их точное определение пока не фиксируется.

### Ограничения этой выгрузки

Это частичная визуальная расшифровка скриншотов, а не машинно-читаемый полный экспорт. Не все таблицы и фрагменты показаны; в частности, по имеющимся изображениям нельзя надёжно восстановить полные определения `companies`, `company_members`, `customers`, `company_settings`, `audit_logs`, `auth_rate_limits` и `d1_migrations`. Некоторые поля в длинных строках требуют повторной проверки из-за обрезки на границах скриншотов.

Поэтому фактическая Preview D1 уже подтверждает ключевые связи SaaS-модели и несколько legacy/SaaS особенностей, но этой выборки ещё недостаточно для создания безопасного PostgreSQL baseline. Следующий read-only этап — получить DDL недостающих таблиц отдельно, а также точные выражения индексов и историю `d1_migrations`. Не запускать миграции и не менять данные в Preview или production на основании одной этой частичной выгрузки.


## 7. Дополнительная фактическая Preview D1 выгрузка (скриншоты 2026-12-01)

По следующим скриншотам уточнены определения ещё нескольких таблиц. Как и в разделе 6, SQL показан порциями по 60 символов; восстановленные фрагменты ниже фиксируют только читаемые части.

### companies
- `id` TEXT PRIMARY KEY; `name` TEXT NOT NULL; `slug` TEXT NOT NULL UNIQUE.
- `status` TEXT NOT NULL DEFAULT 'active', CHECK: `active`, `suspended`, `deleted`.
- `plan` TEXT NOT NULL DEFAULT 'trial'.
- `created_at` и `updated_at` TEXT NOT NULL с DEFAULT `datetime('now')`.
- `phone`, `city` — TEXT nullable.
- `timezone` TEXT NOT NULL DEFAULT 'Europe/Moscow'.

### company_members
- `id` TEXT PRIMARY KEY.
- `company_id` TEXT NOT NULL REFERENCES `companies(id)` ON DELETE CASCADE.
- `user_id` TEXT NOT NULL REFERENCES `users(id)` ON DELETE CASCADE.
- `role` TEXT NOT NULL, CHECK: `owner`, `admin`, `manager`, `cleaner`.
- `status` TEXT NOT NULL DEFAULT 'active', CHECK: `active`, `invited`, `disabled`.
- `created_at`, `updated_at` TEXT NOT NULL, defaults use `datetime('now')`.
- UNIQUE(`company_id`, `user_id`).

### company_settings
- `company_id` TEXT PRIMARY KEY REFERENCES `companies(id)` ON DELETE CASCADE.
- Видны поля `settings_json` с JSON default и `updated_by` со ссылкой на `users(id)` ON DELETE SET NULL.
- `updated_at` TEXT NOT NULL DEFAULT `datetime('now')`.
- Точный текст default `settings_json` и весь DDL требуют машинно-читаемого подтверждения: соответствующий фрагмент на скриншоте частично закрыт/неразборчив.

### customers
- `id` TEXT PRIMARY KEY.
- `company_id` TEXT NOT NULL REFERENCES `companies(id)` ON DELETE CASCADE.
- `name` TEXT NOT NULL; `phone`, `email`, `address`, `notes` — TEXT.
- `created_by` TEXT REFERENCES `users(id)` (действие ON DELETE на видимом фрагменте неразборчиво).
- `created_at`, `updated_at` TEXT NOT NULL DEFAULT `datetime('now')`.

### audit_logs
- `id` TEXT PRIMARY KEY.
- `company_id` REFERENCES `companies(id)` ON DELETE CASCADE.
- `actor_user_id` REFERENCES `users(id)` ON DELETE SET NULL.
- `action` TEXT NOT NULL; `entity_type`, `entity_id` — TEXT.
- `metadata_json` TEXT NOT NULL с JSON default; `ip_address` — TEXT.
- `created_at` TEXT NOT NULL; точное выражение DEFAULT на скриншоте обрезано.

### auth_rate_limits
- `rate_key` TEXT PRIMARY KEY.
- `window_started_at` INTEGER NOT NULL.
- `attempts` INTEGER NOT NULL DEFAULT 0.
- `updated_at` TEXT NOT NULL DEFAULT через `strftime('%Y-%m-%dT%H:%M:%fZ','now')`.

### d1_migrations
- `id` INTEGER PRIMARY KEY AUTOINCREMENT.
- `name` TEXT UNIQUE.
- `applied_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL.

### Ограничения
Скриншоты дают визуально читаемые части DDL, но не дают полного текста каждой таблицы. Для `company_settings`, `customers.created_by`, `audit_logs.created_at` и некоторых закрытых краями строк не фиксируются неразборчивые детали. Не считать этот раздел полноценным экспортом схемы или доказательством списка применённых миграций: для этого отдельно нужен результат SELECT из `d1_migrations`. PostgreSQL baseline пока не создаётся до получения точного списка индексов и миграционной истории.


## 8. История миграций и индексы по скриншотам Console (2026-12-01)

### 8.1. История d1_migrations

На скриншоте результата запроса видны все 10 записей истории, в следующем порядке:

| Порядок | Имя миграции |
|---:|---|
| 1 | `0001_initial.sql` |
| 2 | `0001_initial_saas_schema.sql` |
| 3 | `0002_auth_rate_limits.sql` |
| 4 | `0003_session_company_context.sql` |
| 5 | `0004_company_settings.sql` |
| 6 | `0005_legacy_schema_compatibility.sql` |
| 7 | `0006_order_amount_compatibility.sql` |
| 8 | `0007_saas_constraints_and_relationships.sql` |
| 9 | `0008_rate_limit_schema_alignment.sql` |
| 10 | `0009_password_reset_tokens.sql` |

Это подтверждает, что обе миграции с префиксом 0001 действительно записаны в истории D1, причём `0001_initial.sql` предшествует `0001_initial_saas_schema.sql`. Следовательно, нельзя считать SaaS-файл вторым полноценным baseline: при уже созданных таблицах его `CREATE TABLE IF NOT EXISTS` не заменяет определения, созданные первым файлом. Для определения итоговой структуры нужно учитывать последующие ALTER/rebuild миграции, особенно 0005 и 0007.

На скриншоте значения третьего столбца для миграций показаны как 1–10. Само значение времени `applied_at` в читаемом виде не представлено, поэтому временные метки здесь не фиксируются.

### 8.2. Имена видимых пользовательских индексов

На скриншотах читаются следующие имена индексов:

- `idx_audit_company_created`
- `idx_auth_rate_limits_updated`
- `idx_customers_company`
- `idx_customers_company_created`
- `idx_invitations_company_email`
- `idx_members_company_role`
- `idx_members_user`
- `idx_orders_assigned`
- `idx_orders_company_status`
- `idx_password_reset_expiry`
- `idx_password_reset_user_created`
- `idx_quotes_company`
- `idx_quotes_company_created`
- `idx_sessions_active_company`
- `idx_sessions_user_expiry`

По читаемым фрагментам DDL можно точно подтвердить только следующие выражения:

- `idx_sessions_active_company`: `sessions(active_company_id)`.
- `idx_members_user`: `company_members(user_id)`.
- `idx_orders_assigned`: `orders(assigned_to, status)`.
- `idx_password_reset_user_created`: `password_reset_tokens(user_id, created_at DESC)`.

Остальные определения на скриншотах обрезаны по правому краю. Их точные столбцы, порядок столбцов, сортировку и возможные WHERE-предикаты не восстанавливать по названию индекса.

### 8.3. Ограничения визуальной выгрузки

Скриншоты подтверждают полный список из 10 записей миграционной истории и перечисленные имена видимых пользовательских индексов. Они не являются машинно-читаемым экспортом: большая часть SQL определений индексов обрезана, а полный набор autoindex/unique constraints отдельно не представлен.

До создания PostgreSQL DDL остаётся получить текстовые, не обрезанные определения индексов и при необходимости сверить все таблицы через `PRAGMA index_list` и `PRAGMA index_info`. В частности, нельзя механически переносить SQLite partial indexes или collation semantics без проверки их точного DDL и соответствующего PostgreSQL поведения.

Эти скриншоты не показывают строки данных бизнес-таблиц; дальнейшая работа остаётся на уровне схемы. Не выполнять миграции, не менять данные и не подключать PostgreSQL к Preview/production на основании визуальной выгрузки.


## 9. Дополнительная расшифровка DDL пользовательских индексов (скриншоты 2026-12-01)

По новым скриншотам Console определения всех 15 видимых пользовательских индексов читаются полностью:

| Индекс | Фактическое определение SQLite |
|---|---|
| `idx_audit_company_created` | `audit_logs(company_id, created_at DESC)` |
| `idx_auth_rate_limits_updated` | `auth_rate_limits(updated_at)` |
| `idx_customers_company` | `customers(company_id, created_at DESC)` |
| `idx_customers_company_created` | `customers(company_id, created_at DESC)` |
| `idx_invitations_company_email` | `invitations(company_id, email)` |
| `idx_members_company_role` | `company_members(company_id, role, status)` |
| `idx_members_user` | `company_members(user_id)` |
| `idx_orders_assigned` | `orders(assigned_to, status)` |
| `idx_orders_company_status` | `orders(company_id, status, scheduled_at)` |
| `idx_password_reset_expiry` | `password_reset_tokens(expires_at, used_at)` |
| `idx_password_reset_user_created` | `password_reset_tokens(user_id, created_at DESC)` |
| `idx_quotes_company` | `quotes(company_id, created_at DESC)` |
| `idx_quotes_company_created` | `quotes(company_id, created_at DESC)` |
| `idx_sessions_active_company` | `sessions(active_company_id)` |
| `idx_sessions_user_expiry` | `sessions(user_id, expires_at)` |

### 9.1. Обнаруженные дубли

В фактическом DDL присутствуют две пары индексов с одинаковыми ключами и сортировкой:

- `idx_customers_company` и `idx_customers_company_created`;
- `idx_quotes_company` и `idx_quotes_company_created`.

Это наблюдение по DDL, а не рекомендация немедленно удалять индексы. Перед удалением в PostgreSQL нужно проверить планы запросов, реальные нагрузки и то, не используется ли имя индекса внешними операционными процедурами. В каноническом baseline можно оставить один индекс на каждую пару, если анализ запросов подтвердит эквивалентность и отсутствие зависимости от имён.

### 9.2. Ограничения

Расшифровка основана на видимых фрагментах SQL из Console, разбитых на 60-символьные части. Она подтверждает определения перечисленных пользовательских индексов, но не заменяет отдельную проверку `PRAGMA index_list` и `PRAGMA index_info` для всех таблиц. Автоматические индексы SQLite, создаваемые UNIQUE/PRIMARY KEY, не перечислены здесь как пользовательские индексы.

Индексный слой теперь восстановлен по скриншотам достаточно полно для проектирования чернового PostgreSQL baseline, но до утверждения схемы всё ещё нужно получить машинно-читаемую проверку всех колонок, foreign keys, autoindexes/unique constraints и точного DDL оставшихся таблиц. Не выполнять миграции и не переключать Preview/production.


## 10. Полная визуальная выгрузка DDL таблиц Preview D1 (скриншоты 2026-12-01)

Получены новые скриншоты результата запроса к `sqlite_master`. Ниже фиксируется только то, что читается на изображениях. Это уже покрывает все прикладные таблицы, но не заменяет текстовый экспорт: часть строк перекрыта системной полосой/краем экрана.

### 10.1. Таблицы и подтверждённые определения

**`users`**
- `id TEXT PRIMARY KEY`; `email TEXT NOT NULL COLLATE NOCASE UNIQUE`.
- `password_hash TEXT NOT NULL`; `full_name TEXT NOT NULL`; `phone TEXT`.
- `status TEXT NOT NULL DEFAULT 'active'`, CHECK `active|blocked`.
- `email_verified_at TEXT`; `last_login_at TEXT`.
- `created_at`, `updated_at`: TEXT NOT NULL, DEFAULT `datetime('now')`.

Это фактический Preview DDL и важное подтверждение legacy-ограничения статуса пользователей: `invited/disabled` для users здесь не разрешены, хотя они есть у company_members.

**`companies`**
- `id TEXT PRIMARY KEY`; `name TEXT NOT NULL`; `slug TEXT NOT NULL UNIQUE`.
- `status TEXT NOT NULL DEFAULT 'active'`, CHECK `active|suspended|deleted`.
- `plan TEXT NOT NULL DEFAULT 'trial'`.
- `created_at`, `updated_at`: TEXT NOT NULL, DEFAULT `datetime('now')`.
- `phone TEXT`; `city TEXT`; `timezone TEXT NOT NULL DEFAULT 'Europe/Moscow'`.

**`company_members`**
- `id TEXT PRIMARY KEY`.
- `company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE`.
- `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`.
- `role TEXT NOT NULL`, CHECK `owner|admin|manager|cleaner`.
- `status TEXT NOT NULL DEFAULT 'active'`, CHECK `active|invited|disabled`.
- `created_at`, `updated_at`: TEXT NOT NULL, DEFAULT `datetime('now')`.
- UNIQUE(`company_id`, `user_id`).

**`invitations`**
- `id TEXT PRIMARY KEY`; `company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE`.
- `email TEXT NOT NULL COLLATE NOCASE`.
- `role TEXT NOT NULL`, CHECK `admin|manager|cleaner`.
- `token_hash TEXT NOT NULL UNIQUE`.
- `invited_by TEXT REFERENCES users(id) ON DELETE SET NULL`.
- `expires_at TEXT NOT NULL`; `accepted_at TEXT`.
- `created_at TEXT NOT NULL DEFAULT datetime('now')`.

**`customers`**
- `id TEXT PRIMARY KEY`; `company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE`.
- `name TEXT NOT NULL`; `phone TEXT`; `email TEXT`; `address TEXT`; `notes TEXT`.
- `created_by TEXT REFERENCES users(id) ON DELETE SET NULL`.
- `created_at`, `updated_at`: TEXT NOT NULL, DEFAULT `datetime('now')`.

**`company_settings`**
- `company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE`.
- `settings_json TEXT NOT NULL DEFAULT '{}'`.
- `updated_by TEXT REFERENCES users(id) ON DELETE SET NULL`.
- `updated_at TEXT NOT NULL DEFAULT datetime('now')`.

**`audit_logs`**
- `id TEXT PRIMARY KEY`.
- `company_id TEXT REFERENCES companies(id) ON DELETE CASCADE`.
- `actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL`.
- `action TEXT NOT NULL`; `entity_type TEXT`; `entity_id TEXT`.
- `metadata_json TEXT NOT NULL DEFAULT '{}'`; `ip_address TEXT`.
- `created_at TEXT NOT NULL DEFAULT datetime('now')`.

**`auth_rate_limits`**
- `rate_key TEXT PRIMARY KEY`.
- `window_started_at INTEGER NOT NULL`.
- `attempts INTEGER NOT NULL DEFAULT 0`.
- `updated_at TEXT NOT NULL DEFAULT strftime('%Y-%m-%dT%H:%M:%fZ','now')`.

**`password_reset_tokens`**
- `id TEXT PRIMARY KEY`; `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`.
- `token_hash TEXT NOT NULL UNIQUE`; `expires_at TEXT NOT NULL`; `used_at TEXT`.
- `created_at TEXT NOT NULL DEFAULT strftime('%Y-%m-%dT%H:%M:%fZ','now')`.

**`orders`**
- `id TEXT PRIMARY KEY`; `company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE`.
- `customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL`.
- `quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL`.
- `assigned_to TEXT REFERENCES company_members(id) ON DELETE SET NULL`.
- `created_by TEXT REFERENCES users(id) ON DELETE SET NULL`.
- `scheduled_at TEXT`; `address TEXT`; `service_type TEXT`.
- `details_json TEXT NOT NULL DEFAULT '{}'`.
- `total REAL NOT NULL DEFAULT 0 CHECK(total >= 0)`.
- `status TEXT NOT NULL DEFAULT 'new'`, CHECK `new|scheduled|in_progress|completed|cancelled`.
- `notes TEXT`; `amount_rub INTEGER NOT NULL DEFAULT 0 CHECK(amount_rub >= 0)`.
- `created_at`, `updated_at`: TEXT NOT NULL, DEFAULT `datetime('now')`.

**`quotes`**
- `id TEXT PRIMARY KEY`; `company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE`.
- `customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL`.
- `created_by TEXT REFERENCES users(id) ON DELETE SET NULL`.
- Видимые поля: `service_type TEXT NOT NULL DEFAULT 'regular'`, `area REAL NOT NULL DEFAULT 0`, `rooms INTEGER NOT NULL DEFAULT 0 CHECK(rooms >= 0)`, `bathrooms INTEGER NOT NULL DEFAULT 0 CHECK(bathrooms >= 0)`.
- `details_json TEXT NOT NULL DEFAULT '{}'`; `subtotal REAL NOT NULL DEFAULT 0 CHECK(subtotal >= 0)`; `total REAL NOT NULL DEFAULT 0 CHECK(total >= 0)`.
- `currency TEXT NOT NULL DEFAULT 'RUB'`.
- `status TEXT NOT NULL DEFAULT 'draft'`, CHECK `draft|sent|accepted|rejected|expired`.
- `valid_until TEXT`; `created_at`, `updated_at`: TEXT NOT NULL, DEFAULT `datetime('now')`.
- Дополнительные legacy-поля видны в конце DDL: `cleaning_type TEXT`, `area_m2 REAL`, `amount_rub INTEGER`, `calculation_json TEXT`.
- Ранее имя поля площади в DDL quotes было частично перекрыто. Неоднозначность окончательно разрешена отдельным read-only запросом `PRAGMA table_info(quotes)`: поле cid=5 называется `area`; отдельное legacy-поле `area_m2` присутствует с cid=17. См. раздел 11.

**`sessions`**
- `id TEXT PRIMARY KEY`; `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`.
- `active_company_id TEXT REFERENCES companies(id) ON DELETE SET NULL`.
- `token_hash TEXT NOT NULL UNIQUE`; `expires_at TEXT NOT NULL`.
- `last_seen_at TEXT NOT NULL DEFAULT datetime('now')`.
- `created_at TEXT NOT NULL DEFAULT datetime('now')`.

**`d1_migrations`**
- `id INTEGER PRIMARY KEY AUTOINCREMENT`; `name TEXT UNIQUE`.
- `applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP`.

### 10.2. Служебная таблица Cloudflare

`_cf_KV` (`key TEXT PRIMARY KEY, value BLOB`, WITHOUT ROWID) присутствует в `sqlite_master`. Это внутренняя таблица Cloudflare, не часть прикладной схемы КлинингКальк; не переносить её в PostgreSQL baseline без отдельного подтверждения назначения и владельца данных.

### 10.3. Сверка и оставшиеся проверки

- На скриншотах присутствуют 12 прикладных таблиц: companies, users, company_members, invitations, customers, quotes, orders, sessions, audit_logs, company_settings, auth_rate_limits, password_reset_tokens; отдельно видна d1_migrations.
- Подтверждены критичные FK: `orders.assigned_to → company_members(id)`, а не `users(id)`; `orders.quote_id → quotes(id)`; tenant-owned records в основном удаляются каскадно при удалении компании.
- Подтверждены уникальности `users.email COLLATE NOCASE`, `companies.slug`, `company_members(company_id,user_id)`, токенов сессий/приглашений/reset и ключа rate limit.
- SQLite хранит timestamps преимущественно как TEXT, а `auth_rate_limits.window_started_at` как INTEGER. PostgreSQL mapping должен учитывать фактические форматы и не менять семантику локального `orders.scheduled_at`.
- Неоднозначность поля площади quotes позднее разрешена результатом `PRAGMA table_info(quotes)`: поле `area` имеет cid=5, а отдельное legacy-поле `area_m2` — cid=17. Полный список колонок приведён в разделе 11. Для финальной схемы всё ещё нужна формальная сверка `PRAGMA foreign_key_list`/`index_list` и уникальных autoindexes.
- Никакие данные не читались и не менялись; это только структура. PostgreSQL baseline пока не запускать, Cloudflare Preview и production не переключать.


## 11. Уточнение структуры quotes по PRAGMA table_info (2026-12-01)

Получен read-only результат PRAGMA table_info(quotes) в трёх последовательных скриншотах. Он устраняет ранее отмеченную неоднозначность имени поля площади: поле с cid=5 называется **area**, тип REAL, NOT NULL, DEFAULT 0. Отдельное legacy-поле area_m2 действительно присутствует в конце таблицы, cid=17, тип REAL, nullable.

Полный видимый список колонок и атрибутов:

| cid | column | type | notnull | default | pk |
|---:|---|---|---:|---|---:|
| 0 | id | TEXT | 0 | NULL | 1 |
| 1 | company_id | TEXT | 1 | NULL | 0 |
| 2 | customer_id | TEXT | 0 | NULL | 0 |
| 3 | created_by | TEXT | 0 | NULL | 0 |
| 4 | service_type | TEXT | 1 | 'regular' | 0 |
| 5 | area | REAL | 1 | 0 | 0 |
| 6 | rooms | INTEGER | 1 | 0 | 0 |
| 7 | bathrooms | INTEGER | 1 | 0 | 0 |
| 8 | details_json | TEXT | 1 | '{}' | 0 |
| 9 | subtotal | REAL | 1 | 0 | 0 |
| 10 | total | REAL | 1 | 0 | 0 |
| 11 | currency | TEXT | 1 | 'RUB' | 0 |
| 12 | status | TEXT | 1 | 'draft' | 0 |
| 13 | valid_until | TEXT | 0 | NULL | 0 |
| 14 | created_at | TEXT | 1 | datetime('now') | 0 |
| 15 | updated_at | TEXT | 1 | datetime('now') | 0 |
| 16 | cleaning_type | TEXT | 0 | NULL | 0 |
| 17 | area_m2 | REAL | 0 | NULL | 0 |
| 18 | amount_rub | INTEGER | 0 | NULL | 0 |
| 19 | calculation_json | TEXT | 0 | NULL | 0 |

Важно: PRAGMA table_info подтверждает имена, типы, nullability, defaults и PK, но не показывает CHECK constraints, foreign keys и индексы. Для quotes ранее по sqlite_master визуально подтверждались CHECK для rooms, bathrooms, subtotal, total и status; FK customer_id/created_by с ON DELETE SET NULL и company_id с ON DELETE CASCADE.

Не объединять area и area_m2 при импорте автоматически. Сохранить оба поля в черновой схеме до отдельной проверки runtime использования legacy-полей.

### Вывод и оставшиеся проверки

Неоднозначность quotes разрешена. Это всё ещё визуально полученный результат, а не машинно-читаемый экспорт всей базы. Для утверждения PostgreSQL baseline остаётся проверить runtime использование legacy-полей и формально сверить foreign keys/unique constraints по всем таблицам. Не запускать миграции против существующих баз.


## 12. Повторная фактическая сверка Preview D1 (2026-12-03)

Получены новые скриншоты Cloudflare D1 Console для базы `cleaningcalc-saas-test`. Запросы были read-only: чтение `sqlite_master` и `d1_migrations`; бизнес-строки не запрашивались.

### 12.1. Точная история миграций

Результат `SELECT id, name, applied_at FROM d1_migrations ORDER BY id` показывает 11 записей:

| id | name | applied_at |
|---:|---|---|
| 1 | `0001_initial.sql` | `2026-11-29 17:00:46` |
| 2 | `0001_initial_saas_schema.sql` | `2026-11-29 17:00:46` |
| 3 | `0002_auth_rate_limits.sql` | `2026-11-29 17:00:46` |
| 4 | `0003_session_company_context.sql` | `2026-11-29 18:30:38` |
| 5 | `0004_company_settings.sql` | `2026-11-29 18:30:38` |
| 6 | `0005_legacy_schema_compatibility.sql` | `2026-11-29 19:11:06` |
| 7 | `0006_order_amount_compatibility.sql` | `2026-11-29 19:16:06` |
| 8 | `0007_saas_constraints_and_relationships.sql` | `2026-11-29 19:17:50` |
| 9 | `0008_rate_limit_schema_alignment.sql` | `2026-11-29 19:20:35` |
| 10 | `0009_password_reset_tokens.sql` | `2026-11-30 15:47:39` |
| 11 | `0010_one_time_token_claims.sql` | `2026-12-02 21:46:46` |

Таким образом, ранее зафиксированная история из 10 миграций (раздел 8) была актуальна для выгрузки 2026-12-01, но теперь устарела: в Preview применена дополнительная миграция `0010_one_time_token_claims.sql`.

### 12.2. Подтверждение claim_nonce в фактическом DDL

В новых скриншотах `sqlite_master` видны следующие поля:

- `invitations.claim_nonce TEXT`;
- `password_reset_tokens.claim_nonce TEXT`.

Это согласуется с миграцией `0010_one_time_token_claims.sql` и с назначением одноразового атомарного захвата токенов. Скриншоты также показывают фактические DDL таблиц `orders`, `quotes`, `sessions`, `users`, `companies`, `company_members`, `company_settings`, `customers`, `d1_migrations`, `invitations`, `password_reset_tokens`, `audit_logs` и `auth_rate_limits` в результирующем наборе `sqlite_master`. Визуально читаемые части DDL подтверждают SaaS-роли, связи заказов с `company_members`, совместимые legacy-поля `quotes` и `orders`, а также claim nonce в двух token-таблицах.

### 12.3. Значение для PostgreSQL-переноса

- PostgreSQL draft должен учитывать миграцию 0010 и оба поля `claim_nonce`; текущий черновик уже содержит эти поля, что согласуется с фактическим Preview D1.
- Наличие колонок подтверждено, но одной выгрузки `sqlite_master` недостаточно, чтобы доказать полную эквивалентность конкурентной семантики захвата токенов. Нужны проверки SQL-последовательностей и конкурентных сценариев на реальной D1 и PostgreSQL.
- Это подтверждение относится только к изолированной Preview D1 `cleaningcalc-saas-test`. Production D1 не открывалась и не изменялась.
- Следующие read-only проверки для формального закрытия аудита: `PRAGMA foreign_key_list(...)`, `PRAGMA index_list(...)`, `PRAGMA index_info(...)` для всех прикладных таблиц; отдельно проверить уникальные autoindexes и точные CHECK constraints. Не запускать DDL или миграции в Preview/production в рамках этого аудита.


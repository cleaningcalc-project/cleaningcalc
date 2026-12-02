# Черновик PostgreSQL-схемы КлинингКальк

Статус: DRAFT / NOT FOR PRODUCTION. Подготовлено 2026-12-01 в ветке ru-postgres-migration-plan.

Файл postgres/drafts/0001_preview_schema_draft.sql — первая проектная версия структуры PostgreSQL. Она отражает фактические Preview D1 сведения, доступные из визуальных результатов Console, включая уточнённый quotes.area и отдельное legacy quotes.area_m2. Это не миграция для существующей D1 и не команда переключения приложения.

## Что сохранено из Preview D1

- 12 прикладных таблиц; внутреннюю _cf_KV и служебную d1_migrations в целевую прикладную БД не переносим.
- users.status оставлен с фактическим CHECK active/blocked.
- company_members: owner/admin/manager/cleaner; статусы active/invited/disabled.
- invitations role: admin/manager/cleaner.
- orders.assigned_to ссылается на company_members(id).
- quotes.area и quotes.area_m2 сохранены раздельно.
- auth_rate_limits.window_started_at сохранён как bigint epoch seconds.
- JSON-поля пока TEXT, как в D1.
- orders.scheduled_at сохранён как TEXT: API принимает локальное datetime без timezone offset.
- Email users защищён уникальным индексом по lower(email), заменяющим SQLite NOCASE UNIQUE для этого столбца.

## Допущения, требующие проверки

1. Типы времени. Для абсолютных timestamps выбраны timestamptz. Перед импортом нужно исследовать реальные значения во всех временных столбцах, задать UTC для сессии импорта и проверить преобразование SQLite datetime strings и ISO strings. Импорт пока запрещён.
2. Foreign keys и CHECK. Черновик отражает видимые определения sqlite_master и миграций, но визуальный экспорт не заменяет полную машинную сверку PRAGMA foreign_key_list, PRAGMA table_info, индексов и autoindexes по каждой таблице.
3. Уникальность email. SQLite фактически показывает users.email COLLATE NOCASE UNIQUE. PostgreSQL lower(email) индекс подходит для стандартной нормализации, но нужно определить политику Unicode/casefold и проверить дубликаты перед импортом.
4. Денежные поля. SQLite REAL перенесён как double precision; amount_rub — bigint. До production следует решить, нужна ли точная денежная арифметика через numeric и протестировать округление.
5. Индексы-дубликаты. В D1 две пары индексов имеют одинаковые ключи: customers и quotes. В черновике оставлен один на пару. Перед финальным baseline подтвердить, что это не влияет на операционные процедуры.
6. Некоторые CHECK и FK прочитаны по фрагментам DDL; повторно подтвердить точный список до объявления схемы канонической.

## Runtime-риски, выявленные при просмотре исходников

- functions/api/health.js обращается к sqlite_master и PRAGMA. Для PostgreSQL нужен отдельный health endpoint на information_schema / pg_catalog.
- password/reset.js и invitations/accept.js сначала читают токен, а затем выполняют batch. PostgreSQL реализация должна сделать потребление одноразового токена атомарным и не позволять параллельному повторному использованию; рекомендуемый подход — условный UPDATE ... WHERE ... RETURNING в транзакции.
- password/reset.js использует один usedAt в предикатах следующих statements. Это не является надёжным уникальным доказательством, что именно текущий запрос первым потребил токен: конкурентная операция с совпавшим timestamp может пройти EXISTS. Нужен security fix и конкурентный тест до переноса.
- invitations/accept.js имеет аналогичную многошаговую последовательность и должна быть защищена от двойного принятия.
- Audit log часто записывается отдельным запросом после бизнес-операции. Для PostgreSQL staging определить и протестировать, какие операции должны быть атомарны вместе с audit log.
- Текущие adapter unit tests используют fake pool. Они не доказывают совместимость с настоящим PostgreSQL, особенно типы дат, constraint names, транзакции, rowCount и конкуренцию.

## Обязательные этапы до использования

1. Повторно сверить все фактические DDL, FK, unique constraints, CHECK и индексы с D1.
2. Автоматически просканировать все runtime SQL и сопоставить каждую таблицу/колонку/функцию с PostgreSQL.
3. Написать PostgreSQL integration tests на настоящем PostgreSQL service container, включая reset/invitation concurrency, rate-limit concurrency, FK delete behavior, tenant isolation и timestamps.
4. Сделать отдельный проверенный импортный план с dry-run, row counts, checksum/reconciliation и rollback strategy.
5. Только затем разрабатывать Node.js runtime и отдельный staging.

Никаких данных не переносилось, внешние сервисы не создавались, существующие базы не менялись.


## Одноразовые токены: claim marker

В актуальной Preview-ветке добавлена миграция 0010: таблицы `invitations` и `password_reset_tokens` содержат nullable `claim_nonce`. Каждый запрос на принятие приглашения или сброс пароля генерирует уникальный UUID и записывает его при условном потреблении токена; последующие изменения membership/session/password выполняются только при совпадении этого claim marker. Это устраняет зависимость от совпадения timestamp между параллельными запросами. Черновая PostgreSQL schema синхронизирована с колонками `claim_nonce`, а integration test проверяет их наличие. В PostgreSQL runtime всё равно требуется реализовать атомарное `UPDATE ... RETURNING` в транзакции и тестировать два конкурентных запроса на реальных endpoint-ах.

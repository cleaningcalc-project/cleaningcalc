# Результаты CI: PostgreSQL adapter и draft schema

Дата проверки: 2026-12-01  
Ветка: `ru-postgres-migration-plan`  
Commit, проверенный CI: `b65b77d1a74775fc1a26eac380ace30daa7e55cb`  
Workflow run: [46721810428](https://github.com/cleaningcalc-project/cleaningcalc/actions/runs/46721810428)

## Результат

**SUCCESS** — job `adapter-tests` завершился с `conclusion: success`.

Успешно завершились все шаги:
1. Set up job.
2. Initialize PostgreSQL service container.
3. Checkout repository.
4. Setup Node.js.
5. Install pinned PostgreSQL test driver.
6. Check adapter JavaScript syntax.
7. Run adapter unit tests.
8. Run real PostgreSQL schema integration tests.
9. Stop containers and complete job.

## Что подтверждено

- Черновая PostgreSQL schema применяется к PostgreSQL 16 в CI.
- Проверены 12 прикладных таблиц и предусмотренные тестами ограничения/связи.
- Проверены отдельные сценарии: case-insensitive уникальность email, FK delete behavior, legacy/normalized quote fields, D1-shaped adapter results, конкурентные сценарии reset token и invitation, а также rate-limit upsert.
- Адаптер проходит текущие unit tests и интеграционные тесты на реальном PostgreSQL.

## Что НЕ подтверждено

- Это не полный end-to-end запуск всех API endpoints на PostgreSQL.
- Это не доказательство совместимости всех 73 `prepare(...)` и 8 `batch(...)` вызовов.
- Фактическая схема Preview D1 ещё требует полной read-only выгрузки и сверки с черновиком.
- Не проверены импорт реальных данных, миграция, backup/restore, production нагрузка и юридические требования локализации персональных данных.
- Адаптер не подключён к Cloudflare Preview API и не используется в production.

## Следующие обязательные шаги

1. Получить из Preview D1 полный вывод `sqlite_master`, а также миграционную историю и PRAGMA по таблицам, FK и индексам.
2. Сверить D1 schema с `postgres/drafts/0001_preview_schema_draft.sql`; после этого подготовить canonical PostgreSQL baseline.
3. Расширить интеграционные тесты до API-level сценариев, включая tenant isolation, RBAC, rollback, timestamps и обработку ошибок.
4. Отдельно заменить SQLite-зависимый health endpoint.
5. Только после этого проектировать изолированный staging. Production не переключать.

## Безопасность изменений

Проверка выполнялась в ветке `ru-postgres-migration-plan`. Cloudflare Preview, production, существующие базы и данные не изменялись. Платные ресурсы не создавались.

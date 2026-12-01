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
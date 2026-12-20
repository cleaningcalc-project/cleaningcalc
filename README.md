# КлинингКальк 2.0

SaaS-платформа для клининговых компаний: расчёты, клиенты, заказы, исполнители и финансы в отдельных пространствах компаний.

## Текущая версия

- Релизный кандидат: [PR #17](https://github.com/cleaningcalc-project/cleaningcalc/pull/17).
- Рабочая ветка: `integration/saas-release-candidate`.
- Целевая ветка: `main`.
- PR остаётся Draft. Production не обновлён; слияние и публикация не разрешены.
- Preview D1: `cleaningcalc-v2-preview`. Production D1: `cleaningcalc-main-db-2026`.

## Архитектура

- Cloudflare Pages Functions — API и серверная логика.
- Cloudflare D1 — хранение данных.
- GitHub Actions — проверки, миграции Preview и Preview deployment.
- Роли компании: `owner`, `administrator`, `manager`, `executor`.
- Все бизнес-данные должны быть ограничены `company_id`; исполнители видят только назначенные им заказы.

## Основные возможности кандидата

- Регистрация, подтверждение email, вход/выход и восстановление пароля.
- Приглашение сотрудников и управление ролями.
- Калькулятор с серверным расчётом цены и сохранением истории.
- Клиенты, заказы, назначения исполнителей и события по заказам.
- Учёт оплат клиентов клининговой компании, финансовые сводки и аудит аннулирований.
- Базовая схема SaaS-подписок (миграции 0014–0016: каталог тарифов и подписки, журнал webhook-событий, отдельный курсор времени события провайдера и детерминированный tie-breaker по ID события), серверные ограничения заказов и мест сотрудников, резервирование мест для ожидающих приглашений, read-only API подписки и каталога тарифов, серверный расчёт цены тарифа и кабинет владельца с просмотром стоимости и истории событий; цены по умолчанию не заданы, checkout, оплата и списания не активированы.
- Публичные ссылки на сметы с ограниченным сроком действия и отзывом.
- Публичная маркетинговая страница доступна по `/landing.html`; корневой `/` по-прежнему открывает калькулятор-демо. CTA регистрации открывает `auth.html?mode=register`.

## Разработка и проверки

1. Все обычные изменения вносить в `integration/saas-release-candidate`, не в `main`.
2. Перед существенными изменениями создать backup branch.
3. Запускать локально: `npm run check`.
4. Для PR #17 дождаться успешных GitHub Actions: `validate`, `checks`, `browser-e2e`, `Cloudflare Pages`, `preview-health`, `live-preview-auth-lifecycle`, `live-preview-quote-lifecycle` и `d1-backup-restore-rehearsal`.
5. Browser E2E проверяет гостевой калькулятор и безопасное отображение публичной сметы; отдельные live Preview jobs проверяют реальный D1 lifecycle смет, auth/reset/invitation verification и часть tenant/role boundaries. Эти проверки не заменяют полный тест всех API и реальную доставку email.
6. Документы: [Cloudflare setup](docs/CLOUDFLARE_SETUP.md), [security readiness](docs/SECURITY_READINESS.md), [D1 recovery runbook](docs/RECOVERY_RUNBOOK.md), [SaaS billing architecture](docs/BILLING_ARCHITECTURE.md), [Russian personal-data localization gate](docs/RUSSIAN_PERSONAL_DATA_COMPLIANCE.md), [Russian hosting migration plan](docs/RUSSIAN_HOSTING_MIGRATION_PLAN.md).

## Критические ограничения

- Не применять миграции к Production и не менять Production D1 binding.
- Не подключать реальные данные граждан РФ к текущей Cloudflare D1 архитектуре до закрытия локализационного и юридического gate; см. [docs/RUSSIAN_PERSONAL_DATA_COMPLIANCE.md](docs/RUSSIAN_PERSONAL_DATA_COMPLIANCE.md).
- Не сливать PR #17 и не переключать Production branch без отдельного явного разрешения.
- Не отправлять реальные письма, не менять DNS/домены, секреты или тариф Cloudflare без согласования.
- Не использовать реальные данные клиентов в тестах.
- Не считать успешный CI доказательством реальной доставки почты, восстановления из резервной копии или достаточной стойкости парольного хеширования.

## Известные release gates

1. Подтвердить актуальную доставку email в контролируемый тестовый ящик.
2. Утвердить и внедрить совместимое с Workers хеширование паролей на приемлемых параметрах; текущий Preview PBKDF2 100 000 итераций — временный компромисс и ниже рекомендуемого OWASP уровня.
3. Утвердить RPO/RTO, подтвердить Time Travel eligibility/retention Production D1 и решить вопрос о независимом export archive. Синтетическая D1 export/restore репетиция уже прошла; runbook подготовлен, Production restore не выполнялся.
4. Завершить end-to-end проверку реальной регистрации, доставки писем, resend и приглашений через Resend, а также более широкой матрицы API для нескольких компаний, заказов и платежей. Live Preview уже покрывает проверку токенов, reset/login/logout, приглашённого manager и quote permissions.
5. Утвердить совместимый с Workers KDF на приемлемых параметрах: PBKDF2 100 000 остаётся временным компромиссом ниже рекомендуемого OWASP уровня.
6. Утвердить тарифы, лимиты и платёжного провайдера; схема подписок, серверная проверка лимитов заказов и сотрудников, резервирование мест для приглашённых и read-only обзор подписки и каталог доступных тарифов в кабинете владельца уже реализованы, но checkout, webhooks и рекуррентные платежи пока не реализованы. См. [docs/BILLING_ARCHITECTURE.md](docs/BILLING_ARCHITECTURE.md).
7. Проверить права, конфигурацию и готовность Production отдельно от Preview.

Успешные автоматические проверки не снимают эти ограничения автоматически.

## Node.js pilot runtime (not Production)

The release-candidate branch also contains an isolated Node.js 22 runtime prototype for a future Russian-hosted pilot:

- `npm run pilot:rehearse` exercises installation, upgrade and recovery in temporary databases with simulated email and two synthetic companies.
- In production mode, `npm start` checks the existing private database and binds to loopback. Missing, outdated or inconsistent databases stop startup. Use `npm run pilot:init` for a new pilot and `npm run pilot:upgrade` for a stopped existing pilot. Development mode retains automatic migrations.
- See [the pilot deployment procedure](docs/RUSSIAN_HOSTING_MIGRATION_PLAN.md#pilot-database-lifecycle) for paths and recovery.
- `SQLITE_PATH` selects the local SQLite file; `HOST` defaults to `127.0.0.1`; `PORT` defaults to `3000`; `PUBLIC_ORIGIN` must be the canonical HTTPS origin behind Nginx; keep Node bound to loopback. The Nginx example overwrites `X-Real-IP`/`CF-Connecting-IP`, and the Node adapter derives the rate-limit IP only from the loopback proxy peer.
- `npm run db:backup` creates a consistent SQLite backup without overwriting an existing file.
- `npm run db:verify-backup -- <backup.sqlite>` performs read-only integrity, foreign-key and schema checks.
- `npm run check` now syntax-checks the Node server as well as Functions and scripts.

This runtime is a prototype, not a Production deployment. Do not expose it publicly or load real customer data until full CI, deployment hardening, Russian hosting/data-flow verification and the 152-FZ legal gate are complete. No VPS, domain, DNS, Production binding or real data has been changed.

# Подключение КлинингКальк 2.0 к Cloudflare

Эта инструкция относится к рабочей ветке `feature/saas-foundation`.

## 1. Тип проекта

Код API находится в каталоге `functions/api/` и рассчитан на **Cloudflare Pages Functions**. В Cloudflare Dashboard подтверждено, что текущий проект — Pages project.

## 2. Отдельная тестовая база D1

Не используйте существующие базы `cleaningcalc-saas-test`, `cleaningcalc-main-db-2026` или `cleaningcalc-db` для этих миграций.

Причина: у `cleaningcalc-saas-test` уже есть собственная история из 10 миграций и 13 таблиц (включая `company_members`, `orders`, `quotes`). Это другая схема, не совпадающая с текущей схемой ветки `feature/saas-foundation`. Остальные базы не проверены и не должны считаться пустыми.

Создайте отдельную D1 базу с именем:

`cleaningcalc-v2-preview`

Не удаляйте и не очищайте существующие базы.

## 3. Раздельные D1 bindings через Wrangler

В корне репозитория добавлен `wrangler.jsonc`. Он задаёт `DB` отдельно для двух Pages environments:

- **Preview** → `cleaningcalc-v2-preview` (`96778c5f-91bb-42ef-ba82-c03cb024cf5a`).
- **Production** → `cleaningcalc-main-db-2026` (`4f718cae-4b5a-45c1-ac98-9aeda9eb6c6b`).

Конфигурация добавлена в рабочую ветку `feature/saas-foundation`, не в `main`. Она предназначена для Preview-проверки. `wrangler.jsonc` становится источником конфигурации Pages для полей, которые в нём заданы; перед будущим merge нужно убедиться, что имя Pages-проекта `cleaningcalc`, output directory `.` и оба database ID совпадают с настройками Dashboard.

Не создавайте второй binding `DB` через Dashboard поверх уже существующего. Не меняйте Production binding вручную. После Preview deployment проверьте `/api/health` и убедитесь, что запросы Preview используют тестовую базу.

## 4. Применение миграций

После создания новой базы примените к ней SQL-файлы из репозитория строго по порядку:

1. `migrations/0001_init.sql`
2. `migrations/0002_auth_tokens.sql`
3. `migrations/0003_verification_invitation_binding.sql`
4. `migrations/0004_password_reset_tokens.sql`
5. `migrations/0005_orders.sql`
6. `migrations/0006_order_payments.sql`

Миграция №4 добавляет таблицу одноразовых токенов восстановления пароля. Миграция №5 добавляет заказы, назначения исполнителей и журнал событий с составными внешними ключами, ограничивающими связи одной компанией. Миграция №6 добавляет журнал поступивших оплат, связанный с заказами и участниками той же компании. Миграции №5–6 нужны для соответствующих функций Preview.

Каждый файл применяется один раз. В миграции №3 используется `ALTER TABLE ... ADD COLUMN`; не запускайте её повторно.

Перед выполнением проверьте имя базы в заголовке Cloudflare Console. Оно должно быть `cleaningcalc-v2-preview`.

## 5. Почтовые переменные Preview

Регистрация не отправит письма, пока не настроен почтовый провайдер Resend. Для Preview нужны:

- `RESEND_API_KEY` — Secret.
- `EMAIL_FROM` — подтверждённый отправитель.
- `APP_ORIGIN` — точный публичный HTTPS origin Preview без завершающего слеша.

Добавляйте значения только в Cloudflare Dashboard → Settings → Environment variables / Secrets → Preview. Не помещайте API-ключ в GitHub, код или переписку.

### Проверенная конфигурация отправителя (2026-12-05)

Домен отправки `auth.cleaningcalc.ru` добавлен и получил статус **Domain verified** в Resend (регион `eu-west-1`). Resend подтвердил DKIM TXT и обе SPF CNAME-записи. Обратите внимание: первая SPF-запись в Resend имеет имя `rsend.auth` (именно `rsend`, без второй буквы `e`) и указывает на `rsend-euw1.forge.rmta.net`; вторая — `send.auth` → `send.forge.rmta.net`. В Beget также добавлена рекомендация DMARC `_dmarc.auth` со значением `v=DMARC1; p=none;`.

Для тестовой отправки в окружении **Preview** установлены следующие значения:

- `EMAIL_FROM` — `noreply@auth.cleaningcalc.ru` (Secret).
- `APP_ORIGIN` — `https://feature-saas-foundation.cleaningcalc.pages.dev` (Secret).
- `RESEND_API_KEY` — существующий Secret; не заменять и не публиковать.

После изменения Preview variables/secrets необходимо создать новый Pages deployment: новые значения применяются к следующему развёртыванию. Production environment остаётся без изменений. Если сохранение настроек Cloudflare не подтверждено, сначала проверьте значения в Dashboard — секретные значения после сохранения отображаются как зашифрованные.

## 6. Проверки после Preview deployment

1. `/api/health` — D1 доступна.
2. `/auth.html` — страница входа и регистрации открывается.
3. Регистрация тестовой компании.
4. Подтверждение электронной почты.
5. Вход и загрузка тарифов компании.
6. Сохранение тестового расчёта и его появление в истории.
7. Изменение тарифов и повторный расчёт.
8. Приглашение сотрудника и проверка его роли.
9. Проверка изоляции данных двух тестовых компаний.
10. Запрос письма восстановления пароля, смена пароля по одноразовой ссылке и проверка отзыва старых сессий.

## 7. Что пока запрещено делать

- Не объединять Draft Pull Request №3.
- Не менять production branch с `main`.
- Не менять Production D1 binding.
- Не применять эти миграции к существующим базам.
- Не удалять старые таблицы или базы.
- Не добавлять секреты в репозиторий.
- Не открывать публичную регистрацию до проверки почты, сессий и изоляции компаний.

Текущая проверка GitHub Actions подтверждает синтаксис JavaScript и базовые SQL/tenant-isolation тесты. Она не заменяет проверку удалённой Cloudflare D1 и реальных Preview-сценариев.

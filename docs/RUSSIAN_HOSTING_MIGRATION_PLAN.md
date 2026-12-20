# Russian Hosting Migration Plan — КлинингКальк 2.0

**Status:** architecture and provider shortlist only. No account, server, domain, DNS, payment or Production resource has been created or changed.

## Executive recommendation

For a Russian-market launch, the current Cloudflare D1 stack should remain a development/Preview environment only until the personal-data localization assessment is closed. The likely migration target is one Linux VPS in a verified Russian data centre, with the primary database and API processing in that same Russian environment.

The first implementation should preserve the current SQLite-compatible schema and SQL rather than immediately rewriting every query for PostgreSQL. A small Node.js 22 service can host the existing static frontend and adapt the current Pages Functions handlers to a compatible request/environment interface. The release-candidate branch now includes an isolated Node HTTP runtime, an allowlisted API router, a SQLite-backed D1 compatibility adapter, and an ordered migration runner. A SQLite database on the same host is the lowest-refactor first step for a small pilot. The runtime remains a prototype until the complete CI suite and deployment/security gates pass.

Before real customer data is accepted, Russian counsel must confirm the operator/processor roles and actual 152-FZ obligations. The technical hosting location alone does not settle legal compliance.

## Provider shortlist against the existing cost ceiling

The prior project constraint is a hard target of no more than 1,500 ₽/month for hosting. Public prices are indicative and must be reconfirmed in the provider's order form before purchase.

| Candidate | Published configuration | Indicative monthly price | Notes |
|---|---|---:|---|
| AdminVPS Russia — Micro | 2 vCPU, 4 GB RAM, 60 GB NVMe | 799 ₽ | Official Russia VPS page lists weekly backups as included. Confirm the selected physical data-centre address, backup scope/retention, renewal price and DPA before ordering. |
| FirstVDS — Разгон NVMe | 2 CPU, 4 GB RAM, up to 60 GB NVMe, Moscow | 1,449 ₽ | Official current tariff page lists this configuration at 1,449 ₽/month from 14 Dec 2026. Automatic backup is shown as off by default; the price leaves almost no room for independent backup storage. |
| Selectel VDS | 2 CPU, 2 GB RAM, 40 GB SSD | 800 ₽ | Official price page lists the tier, but the current VDS pages report configurations sold out. Not a dependable purchase option until availability is confirmed. |
| Timeweb Cloud | 1 CPU, 2 GB RAM, 30 GB NVMe | 3,000 ₽ | Current official Ultra tariff is above the budget; not suitable under the present ceiling. |

Sources:
- AdminVPS Russia VPS: https://adminvps.ru/vps/vps_russia.php
- FirstVDS official tariff/pricelist: https://firstvds.ru/docs/tariffs.html
- Selectel VDS pricing and availability: https://vds.selectel.ru/ru/pricing.html
- Timeweb Cloud server tariffs: https://timeweb.cloud/services/vds-vps

### Provisional preferred candidate

AdminVPS Micro is the first candidate to validate because the published 2 vCPU / 4 GB / 60 GB NVMe configuration is below the 1,500 ₽ ceiling and the Russia VPS page advertises weekly backups. It is not approved or selected. Before any purchase, obtain written confirmation of:
- the actual data-centre city and that all primary storage for the chosen VPS is physically in Russia;
- whether backup copies and support/monitoring logs are also kept in Russia;
- weekly backup retention, restore procedure, restore charges and whether the whole VPS or only selected volumes are protected;
- the monthly renewal price, IP address charges, VAT and any mandatory add-ons;
- data-processing terms, security incident notification and deletion procedure.

If these confirmations are not satisfactory, compare the FirstVDS NVMe tariff and a Russian-region object-storage backup separately. Do not select solely on the cheapest headline price.

## Implemented Node runtime prototype (not production-ready)

The release-candidate branch now contains:
- `server/d1-adapter.js`: isolated Node built-in SQLite implementation of the D1 methods used by the current handlers, including transactional `batch()`.
- `server/http-server.js`: Node HTTP adapter with an explicit allowlist of public API routes, static-file allowlisting, a 1 MiB request-body cap, malformed-path rejection, and a loopback-only default bind address.
- `scripts/migrate-sqlite.mjs`: ordered, per-file transactional migrations tracked in `_schema_migrations`; reruns skip already applied files.
- `scripts/import-d1-sqlite.mjs` / `npm run db:import-d1 -- <wrangler-data-export.sql>`: imports a Wrangler D1 data-only SQL export into a freshly migrated, empty SQLite database. It rejects non-INSERT SQL, unknown tables, pre-populated targets and local migration-ledger overwrites; it skips the Cloudflare-only `d1_migrations` ledger, imports in one transaction and requires a clean foreign-key check. This is a guarded synthetic-data import path, not yet a full production migration procedure: export format compatibility, full table-by-table parity, password-hash compatibility, token/session policy and real cutover still require dedicated validation.
- `scripts/backup-sqlite.mjs`: consistent SQLite snapshot via `VACUUM INTO`, refuses overwrite, restricts permissions to 0600, and verifies integrity, foreign keys and required schema before reporting success.
- `scripts/verify-sqlite-backup.mjs`: read-only integrity, foreign-key and required-schema verification; it does not restore or modify the source file.
- `scripts/restore-sqlite.mjs`: validates a backup, restores it into a new database file, revalidates the copy and atomically publishes it without overwriting an existing destination.
- `npm run db:backup` creates a backup; `npm run db:verify-backup -- <file>` verifies one; `npm run db:restore -- <backup.sqlite> <new-database.sqlite>` restores to a new file.
- `scripts/prune-sqlite-backups.mjs` supports a dry-run retention preview by default; `npm run db:prune-backups -- --apply --keep 14` removes only older, tool-generated backup files. Non-matching files, directories and symbolic links are ignored. `SQLITE_BACKUP_DIR` configures the backup/retention directory.
- `scripts/check-sqlite-backup-health.mjs` checks that a managed backup exists, is recent (default maximum age 26 hours), has mode 0600, passes read-only integrity/foreign-key/schema verification, and that free disk space is above the configured threshold (default 1 GiB). Configure `SQLITE_BACKUP_MAX_AGE_HOURS` and `SQLITE_MIN_FREE_GB` to adjust thresholds; `npm run db:check-backup-health` runs the check.
- `deploy/systemd/cleaningcalc-backup.service.example` and `cleaningcalc-backup.timer.example` provide an example daily 02:15 server-local-time schedule: create a backup, check its freshness/integrity and available disk space, then retain the newest 14 managed backups. They are templates only and must be reviewed and installed manually on an approved host.
- `npm start` checks the existing database in production mode. Development startup applies pending migrations. Configure `SQLITE_PATH`, `HOST`, `PORT`, and `PUBLIC_ORIGIN` for the target environment. The default host is `127.0.0.1`; keep it loopback-only behind Nginx. Set `PUBLIC_ORIGIN` to the exact canonical HTTPS origin (for example `https://app.example.ru`) and `APP_ORIGIN` to the same origin for email links. The Node runtime now refuses to start with `NODE_ENV=production` unless both are present, canonical HTTPS origins and exactly match; this prevents Host-header-derived or misdirected verification/reset links. Nginx must overwrite, not append, `X-Real-IP` and `CF-Connecting-IP` with `$remote_addr`; the Node adapter trusts `X-Real-IP` only when the TCP peer is loopback and always replaces the incoming `CF-Connecting-IP` header before rate limiting. Do not expose the Node port directly to the Internet. If a non-loopback bind is ever required, review firewall/proxy trust separately first.
- `tests/d1-adapter.test.js` and `tests/http-server.test.js`: adapter semantics, full migration chain, API dispatch, static path allowlist and request-size guard.

This is an isolated prototype only. It has not yet been connected to the Cloudflare Preview deployment, production mail delivery, a reverse proxy, TLS, backups, monitoring, or a Russian VPS. Before external exposure, complete the deployment security review, verify all environment bindings and mail integrations, and run the complete CI suite. Keep real customer data off this pilot runtime until the 152-FZ/legal assessment and hosting-location verification are complete.

## Target architecture

### Phase 1 — compatible pilot stack

- Linux LTS server in a verified Russian data centre.
- Node.js 22.19.0 or newer (required by the pinned Wrangler toolchain; also includes `StatementSync.columns()`) application process managed by systemd.
- Existing static HTML/CSS/JS served by the same origin.
- Small HTTP router that dispatches only allowlisted /api/* paths to the existing functions/api/** handlers.
- Request handlers receive a Web Request, environment object and a D1-compatible database adapter.
- SQLite database on encrypted server storage, WAL mode, foreign keys enabled, restricted file permissions and a dedicated unprivileged service account.
- Caddy or Nginx reverse proxy for HTTPS, request-size limits, security headers and rate limiting at the edge. The current Nginx example forwards the client address as `X-Real-IP` and `CF-Connecting-IP`; the application only trusts the former from a loopback TCP peer and replaces the latter itself.
- Secrets in systemd environment/secret files with root-only permissions; never in Git or frontend JavaScript.
- No Cloudflare D1 connection in the Russian production request path.

The database adapter must preserve the semantics relied on by the current application, especially atomic batch() operations, meta.changes, unixepoch(), changes(), foreign keys, unique indexes and immutable payment/snapshot triggers. It must not pretend that multiple independent statements are atomic.

### Phase 2 — database scale path

Keep SQLite for the first controlled pilot if concurrency and write volume remain modest. Monitor database size, write-lock time, API latency, memory and backup duration. Move to PostgreSQL before write contention or operational requirements justify a second service. PostgreSQL is a planned scale path, not part of the initial low-cost migration: it requires a deliberate SQL/data-access refactor and fresh integration testing.

### Phase 3 — backups and operations

- Daily encrypted database backup to a separate storage location that is verified to be in Russia.
- Retain at least 7 daily and 4 weekly restore points as a proposed starting policy.
- Keep provider snapshots as an additional layer, not the only backup.
- Run a scheduled backup integrity check and monthly isolated restore drill.
- Monitor disk capacity, CPU, RAM, database errors, failed login spikes, backup age and TLS expiry. The application exposes a no-store `/api/health` endpoint that verifies database connectivity and required schema without returning customer data; use it for an external uptime check. The systemd unit restarts on process failure and rate-limits crash loops, but it does not replace endpoint monitoring or alert delivery.
- Define an incident owner and tested restore runbook before customer onboarding.

Backup storage pricing and the provider's actual retention/restore guarantees must be confirmed. If independent backups push the total above 1,500 ₽/month, do not silently omit them: either negotiate an acceptable package, reduce the scope, or explicitly revise the budget.

## Migration implementation sequence

1. **Legal and provider gate:** counsel review, seller/operator roles, data-centre verification, processing terms, backups and cost confirmation.
2. **Runtime adapter:** create a separate server/ Node runtime without changing Cloudflare Pages behavior. Implement and unit-test D1-compatible database methods and transactional batches.
3. **Route parity:** map all existing API endpoints to their existing handlers. Add integration tests for auth, registration, password reset, invitations, customers, calculations, settings, orders, payments, quote lifecycle, role checks and tenant boundaries.
4. **SQLite compatibility:** apply all migrations to a fresh local SQLite file, compare schema objects/triggers, run the complete test suite against the adapter, create a synthetic database backup, and verify it read-only.
5. **Preview deployment:** deploy only synthetic fixtures to a temporary Russian-region test server. Confirm public health, HTTPS, logs, backups and restore.
6. **Security:** add firewall rules, SSH key-only access, automatic security updates, least-privilege service account, secret rotation, rate limiting and alerting. Review email, analytics, monitoring and CDN data flows for cross-border exposure.
7. **Data migration rehearsal:** export synthetic Preview data, transform/import it into a fresh isolated target, compare row counts, tenant isolation, financial totals, tokens, indexes, triggers and foreign keys, then rehearse rollback.
8. **Production migration:** only after explicit owner approval, an agreed maintenance window, verified backups and a final legal/technical gate. Never copy real customer data before localization and legal approval.

## Rollback strategy

- Keep the existing Cloudflare environment as non-PII development/reference only.
- During migration rehearsal, preserve the source dataset unchanged and use isolated copies.
- Production cutover must be a separately approved event with a frozen write window and verified final backup.
- If validation fails before reopening writes, point the domain back to the prior approved Russian deployment or restore the pre-cutover snapshot.
- Do not roll back to Cloudflare for real Russian personal data unless counsel confirms that the resulting data flow is lawful.

## Open release gates

- [ ] Russian counsel signs off on the data flow, operator/processor roles and applicable 152-FZ requirements.
- [ ] Provider confirms physical data-centre location in Russia and the location of backups/logs/support records.
- [ ] Total monthly server + independent backup + mandatory add-ons is within the approved budget.
- [ ] Node runtime and D1-compatible adapter are implemented and pass the full test suite.
- [ ] All API routes pass role and tenant-isolation integration tests on the Russian Preview host.
- [ ] Email provider, monitoring, CDN and support tooling are reviewed for personal-data transfers.
- [ ] Backup and restore drills pass on the target Russian infrastructure.
- [ ] Owner explicitly approves the paid resource, migration window and Production cutover.

## Non-actions

This document does not authorize or perform a purchase, create a hosting account, register a domain, change DNS, export Production data, migrate real customer records, alter Cloudflare bindings or deploy to Production.

## VPS deployment reference files (configuration only)

The branch includes example files for a future, manually approved Russian VPS deployment:
- `deploy/systemd/cleaningcalc.service.example`: unprivileged service account, private writable state directory, restrictive umask, systemd sandboxing, bounded restart rate (maximum five starts per 60 seconds), and graceful stop timeouts.
- `deploy/nginx/cleaningcalc.conf.example`: HTTPS reverse proxy template, request-size cap, security headers and loopback-only upstream.

These are templates, not an installed service. Do not copy them into a live host without adapting paths, domain, certificate locations, Node/npm paths and operating-system policy. The examples do not create accounts, issue certificates, change firewall rules or configure DNS.

### Required environment file

Create `/etc/cleaningcalc/cleaningcalc.env` outside the repository and restrict it to root/service access (for example mode 0600, owned by root and the service group). The file should contain only deployment-specific values:

```ini
NODE_ENV=production
SQLITE_PATH=/var/lib/cleaningcalc/cleaningcalc.sqlite
SQLITE_BACKUP_DIR=/var/backups/cleaningcalc
HOST=127.0.0.1
PORT=3000
PUBLIC_ORIGIN=https://app.example.ru
APP_ORIGIN=https://app.example.ru
# Leave email credentials unset for the offline rehearsal.
```

The example values are placeholders. Never commit secrets, paste them into the frontend, or use a real API key in test logs. Email sending must remain disabled until a controlled mailbox test and sender-domain verification are approved. The mail adapter supports Resend and Yandex Cloud Postbox. See deploy/PILOT.md for offline checks, service account configuration and controlled delivery testing.

### Deployment sequence (not executed)

1. Verify the provider's actual Russian data-centre and backup locations, legal terms and full monthly cost.
2. Install a supported Node.js 22 release and Nginx/Caddy; create a dedicated `cleaningcalc` system user with no interactive login.
3. Deploy a reviewed release-candidate build into `/opt/cleaningcalc`; create `/var/lib/cleaningcalc` owned by the service user with mode 0700.
4. Create the environment file outside the repository; set the canonical HTTPS origin and local-only bind address.
5. Prepare the database as the service user following the pilot database lifecycle below.
6. Install the adapted systemd unit and reverse-proxy configuration; validate configuration syntax before enabling either service.
7. Restrict inbound firewall access to SSH and HTTPS; do not expose port 3000 publicly.
8. Verify health, auth routing, email delivery to a controlled mailbox, log redaction, backup retention and an isolated restore rehearsal using synthetic data.
9. Keep the environment private until legal, security and operational gates are signed off. Real customer data and Production cutover require separate explicit approval.

Before enabling the backup timer, create `/var/backups/cleaningcalc` and grant it to the service account (for example `install -d -o cleaningcalc -g cleaningcalc -m 0700 /var/backups/cleaningcalc`). The timer uses the host's local system timezone; configure the host timezone deliberately or change `OnCalendar` to an explicit UTC schedule. Install/enable the unit files only after reviewing paths, Node/npm location, permissions and retention policy. The 14-file policy is a starting point, not a compliance retention schedule; ensure a separate off-host copy exists before pruning local backups.

The template deliberately binds Node to `127.0.0.1`; Nginx is expected to proxy to it on the same host. Do not change this to `0.0.0.0` unless a separately reviewed network design requires it.

## Pilot database lifecycle

For an offline rehearsal, run `npm run pilot:rehearse` from the release checkout with Node 22.19+ on Linux. It uses temporary databases, loopback HTTP and simulated email. It does not read application credentials or change the configured database. The test exercises a live SQLite backup, restore to a fresh file, login to both accounts and separation of orders.

For an isolated host, provision separate service-owned directories with mode 0700. Use the same absolute paths in the service environment and backup unit. The backup process has no need for mail or billing credentials. Run these commands as the service user from the release checkout, with both paths exported:

```sh
export SQLITE_PATH=/var/lib/cleaningcalc/cleaningcalc.sqlite
export SQLITE_BACKUP_DIR=/var/backups/cleaningcalc
```

- **New installation** — run `npm run pilot:init` once. The database is published only after creating and restoring a verified backup. Existing files are never replaced.
- **Upgrade** — stop the service and backup timer, keep the old release available and run `npm run pilot:upgrade`. Allow space for the backup, restored copy and SQLite journals. The command checks migration history and schema, holds a writer reservation, verifies the backup, rehearses the upgrade on the restored file and then applies pending migrations together in a transaction. An up-to-date database requires no changes.
- **Start** — run `npm run pilot:check`, start the service and check `/api/health` through loopback. Confirm the backup timer is active after a successful upgrade. The service validates the database and configured trial plan before opening a listener. An empty trial configuration still permits unrestricted signup. Keep the pilot private.
- **Recovery** — stop writes. Use the previous matching release and `node scripts/restore-sqlite.mjs BACKUP_PATH NEW_PATH` with a fresh private destination. Point `SQLITE_PATH` at that file, run `npm run pilot:check` and update both the service and backup paths together after review. Preserve the old database and sidecars. Keep the pre-upgrade snapshot separately before normal retention resumes.

The Nginx template omits access logging for URLs that may contain authentication tokens. Review upstream and error logging separately. This procedure does not provision hosting, validate data location, deliver real mail or establish an off-host backup.

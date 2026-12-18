# D1 Recovery Runbook — КлинингКальк 2.0

**Status:** operational draft; Production recovery has not been rehearsed.  
**Scope:** Cloudflare D1 databases used by the КлинингКальк Pages Functions application.

## Recovery objectives (proposed, not yet approved)

| Objective | Proposed target | Evidence / limitation |
|---|---:|---|
| Recovery Point Objective (RPO) | 1 minute | D1 Time Travel supports point-in-time bookmarks within the retention window. Actual Production database version and account plan have not been inspected. |
| Recovery Time Objective (RTO) | 4 hours | Planning target only. The isolated export/restore rehearsal passed, but a Production incident restore has not been timed. |
| Time Travel retention | 7 days on Workers Free; 30 days on Workers Paid | Cloudflare documentation; actual account plan and Production database eligibility must be confirmed before release. |
| Independent export retention | Not configured | No scheduled export archive or R2 bucket is configured by this repository. Long-term off-database retention remains an open decision. |

These are proposed service objectives, not a guarantee or a statement of the current Production configuration. The owner must approve or change them before the Production launch gate is closed.

Cloudflare documents that D1 Time Travel is always on for databases using the production storage backend, with 7 days of history on Workers Free and 30 days on Workers Paid. It can restore to a bookmark or timestamp within the retention window. See [Cloudflare D1 Time Travel and backups](https://developers.cloudflare.com/d1/reference/time-travel/).

## What has been tested

- The isolated CI rehearsal created two temporary D1 databases in the Western Europe region, applied all 13 migrations to the source, inserted synthetic records for two tenants and exported schema and data separately.
- The schema and data were restored into a separate temporary D1 database.
- The restored database matched the source data snapshot and 48 schema objects; all six immutable-ledger/snapshot triggers were present and PRAGMA foreign_key_check returned zero violations.
- The temporary databases were deleted by the workflow.
- A read-only wrangler d1 time-travel info check retrieved a current bookmark for the Preview D1 database.

This is synthetic-data evidence. It is not a restore of Production data and does not prove that the Production database is eligible for the same Time Travel behavior.

## Incident roles and approvals

1. **Incident commander:** records the incident, customer impact, chosen recovery point and approval.
2. **Database operator:** performs the approved export/restore or Time Travel operation and records the command output.
3. **Application verifier:** checks health, authentication, tenant isolation, calculations, orders, payments, reversals and public quotes after recovery.

A Time Travel restore overwrites the selected database in place and cancels in-flight queries/transactions. It is destructive. **Never run it automatically from CI.** A Production restore requires explicit owner approval immediately before execution.

## Time Travel recovery procedure

### 1. Stabilize and capture evidence

- Declare the incident and pause or disable writes using the approved operational procedure.
- Record the UTC incident time, suspected corruption window, affected tenant scope and last known good application deployment.
- Confirm the Cloudflare account and database name/ID from the approved Production configuration. Do not rely on a guessed database name.
- Retrieve and record the current bookmark before choosing a restore point:

~~~bash
npx wrangler d1 info cleaningcalc-main-db-2026 --env production
npx wrangler d1 time-travel info cleaningcalc-main-db-2026 --env production
~~~

These commands are read-only. Inspect the info output's storage version: Time Travel is supported only when the database reports version: production; a legacy version: alpha database uses the older snapshot backup API. Also verify the actual account plan and retention window before relying on any bookmark. The Production version and bookmark have not been retrieved by this project workflow.

### 2. Select a recovery point

- Use the incident timeline and application logs to select a timestamp immediately before the unwanted change.
- Retrieve the nearest available bookmark at or before that timestamp:

~~~bash
npx wrangler d1 time-travel info cleaningcalc-main-db-2026 --env production --timestamp="YYYY-MM-DDTHH:MM:SSZ"
~~~

- Verify the timestamp is within the actual plan retention window.
- Record the selected bookmark and the current bookmark. Do not proceed if the database identity, target time or incident scope is uncertain.

### 3. Obtain approval, then restore

Only after explicit approval from the owner and incident commander:

~~~bash
npx wrangler d1 time-travel restore cleaningcalc-main-db-2026 --env production --bookmark="<APPROVED_BOOKMARK>"
~~~

The command overwrites Production in place. Do not add the force flag to bypass the confirmation prompt during an incident.

Record the previous bookmark returned by Cloudflare. It is the recovery point to use if the restore itself must be undone. Cloudflare documents the restore as destructive and notes that the previous bookmark can be used to reverse a mistaken restore.

### 4. Validate before reopening writes

- Confirm /api/health reports a connected database.
- Verify authentication, session revocation and account membership.
- Verify at least two tenant boundaries and the owner/administrator/manager/executor permission matrix.
- Verify calculations and customer snapshots.
- Verify orders, events, payments and reversal history.
- Verify active, expired and revoked public quote links.
- Check foreign keys and required triggers using a read-only validation procedure.
- Compare critical row counts and financial totals with the incident's known-good evidence.
- Reopen writes only after the incident commander approves the validation results.

### 5. If the restore point was wrong

Use the previous bookmark returned by the restore operation to restore the database to its pre-restore state. This is also a destructive in-place operation and requires the same explicit approval and validation process.

## Export and restore procedure

The CI rehearsal uses schema and data exports separately because dependent rows can fail if they are imported before referenced unique indexes exist.

For an approved recovery into a **new, isolated D1 database**:

1. Create a temporary destination database in the approved account/region.
2. Apply the repository's versioned migrations to establish the target schema.
3. Export schema and data from the approved source as separate files.
4. Import schema first, then data.
5. Compare schema objects, migration history, tenant data, financial ledgers and foreign-key checks.
6. Keep the source database unchanged until the restored copy has been validated.
7. Do not switch Production bindings or delete the source database without explicit approval.

The exact commands should be generated from the confirmed source/destination database IDs and reviewed at incident time. The CI rehearsal script is the executable reference for the isolated process: scripts/check_d1_backup_restore.mjs.

## External backup archive — open decision

This repository does not configure scheduled exports to R2 or another independent storage account. Time Travel is useful for point-in-time recovery within its retention window, but it is not an independent off-account archive. Cloudflare documents exporting D1 to R2 for longer retention.

Before enabling an archive, the owner must approve:
- retention period (proposed starting point: daily snapshots retained for 30 days);
- storage location, access policy and encryption controls;
- export schedule and alerting;
- restore drill cadence;
- any additional Cloudflare storage/workflow costs.

No R2 bucket, scheduled export or billing change has been created by this runbook.

## Release gate

Before Production launch, confirm the actual Production D1 storage version, account plan and Time Travel retention; approve the RPO/RTO targets; document the on-call owner and incident approval path; and schedule a restore drill into an isolated database. Do not close this gate based only on the Preview bookmark or synthetic CI rehearsal.

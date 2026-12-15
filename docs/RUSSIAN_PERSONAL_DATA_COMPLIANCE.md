# Russian Personal Data Localization — Release Gate

**Status:** open blocker. This is a technical risk assessment, not legal advice. Do not onboard real Russian customer personal data until the legal and infrastructure model has been reviewed.

## Why this matters

КлинингКальк is intended for cleaning companies operating in Russia. The application stores or can store personal data, including:

- user email addresses and names;
- employee accounts and company memberships;
- customer names, phone numbers and cities;
- client contact snapshots attached to calculations and orders;
- authentication/session and verification metadata.

Article 18(5) of Federal Law 152-FZ, as amended by Federal Law 23-FZ of 28 February 2025 and effective from 1 July 2025, restricts the recording, systematization, accumulation, storage, updating and extraction of personal data of Russian citizens using databases located outside the Russian Federation, subject to the exceptions stated in the law.

Primary references:
- [152-FZ, Article 18 — current text](https://www.consultant.ru/document/Cons_doc_LAW_61801/cbf4e15b7c330f9372e876cdf2bc928bad7950ef/)
- [Ministry of Digital Development clarification, 12 May 2025](https://www.consultant.ru/document/cons_doc_LAW_511584/)

The exact applicability, operator/processor roles and any statutory exception must be assessed by qualified Russian counsel for the actual business and data flows.

## Cloudflare D1 location limitation

Cloudflare's current D1 data-location documentation lists these D1 database jurisdictions:

- EU
- United States
- FedRAMP

Russia is not a supported D1 database jurisdiction. D1 location hints such as Western Europe or Eastern Europe are placement hints, not a Russian data-residency guarantee. Jurisdiction is selected at database creation and cannot be added or changed later.

Reference: [Cloudflare D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/).

Cloudflare separately documents Russia as a possible Regional Services processing region. Regional Services can constrain where supported traffic processing and Workers execution occur for a configured custom domain; it does not make a D1 database reside in Russia. D1 database storage jurisdiction and request-processing region are separate controls.

Reference: [Cloudflare Workers Regional Services](https://developers.cloudflare.com/data-localization/how-to/workers/).

## Current project facts and unknowns

- The application uses Cloudflare Pages Functions and D1.
- The repository contains Preview and Production D1 IDs, but the repository configuration does not establish the physical location or jurisdiction of either existing database.
- A read-only Time Travel bookmark was checked for Preview. This is not evidence of Russian data residency.
- The temporary D1 backup/restore test databases were explicitly created with a Western Europe location hint and contained synthetic fixtures only.
- Production D1 location, jurisdiction, Workers processing region and any applicable Cloudflare account-level localization settings have not been inspected.
- Resend sender configuration and the full email data flow also need a separate cross-border processing review.
- No Production migration, data export, binding change or deployment was performed for this assessment.

Do not infer the physical location of an existing D1 database from the account's current user location, a Wrangler configuration file or a location hint used for a temporary test database.

## Recommended technical direction

Before Russian customer data is accepted, choose a hosting design whose primary database and initial personal-data processing are demonstrably located in Russia.

A likely direction is:
1. Move the primary application API and database to a Russian hosting/data-center provider.
2. Keep the primary customer, employee, calculation, order and payment data in that Russian environment.
3. Review whether static assets can remain on a CDN and whether any edge/API proxy processes personal data outside Russia.
4. Review email delivery, logs, analytics, monitoring, backups and support tooling as separate data flows.
5. Keep tenant isolation, role checks, append-only payment ledger and backup/restore guarantees from the current application design when migrating the persistence layer.

This is an architectural direction, not an approved migration plan. Provider selection, cost, data-center location, security controls and the migration approach still need evaluation. Do not create a new paid hosting resource or migrate Production without explicit approval.

## Pre-launch checklist

- [ ] Russian counsel confirms the operator/processor roles and applicability of 152-FZ Article 18(5), including any relevant exception.
- [ ] Confirm the seller's legal status and the contracting party for the SaaS.
- [ ] Select and verify a Russian data-center location for the primary database.
- [ ] Verify where API code processes PII and where logs, analytics, backups and email provider data are stored.
- [ ] Document any cross-border transfers and complete required assessments/notifications before enabling them.
- [ ] Prepare privacy policy, personal-data processing notice/consent, public offer and customer data-processing terms with legal review.
- [ ] Define retention, deletion, subject-access, correction and incident-response procedures.
- [ ] Run tenant-isolation and backup/restore tests on the final Russian-hosted architecture.
- [ ] Only after approval, migrate data and onboard real Russian companies.

## Release decision

Until this gate is closed, the current Cloudflare D1 architecture must be treated as Preview/development infrastructure only for the Russian market. Do not add real Russian customer personal data to the current D1 environment. Keep Production unchanged. Any migration must preserve the tested company isolation, authentication lifecycle, quote authorization, order/payment ledger and recovery guarantees.

## Preview D1 location observation — 15 December 2026

The release-candidate live Preview auth lifecycle workflow queried the configured Preview database using Wrangler `d1 info` and recorded:

- Database name: `cleaningcalc-v2-preview`.
- Wrangler `running_in_region`: `EEUR`.
- Wrangler `jurisdiction`: `null` (no jurisdiction value reported by this command).
- The same workflow reported the Preview Time Travel bookmark, but did not change or restore the database.

This observation is not proof of an exact physical data-centre address or a legal conclusion about every processing flow. It does confirm that the current Preview database does not report a Russian jurisdiction, so it must not be treated as evidence of Russian data residency. Re-check the actual database metadata and all related data flows as part of the migration/legal gate. The workflow performed health and metadata reads only; it did not migrate or modify Production.

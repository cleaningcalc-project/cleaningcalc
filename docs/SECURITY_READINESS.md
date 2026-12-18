# КлинингКальк 2.0 — security readiness notes

This is an engineering checklist for the current Preview branch. It is not a security certification and does not authorize a Production release.

## Verified in Preview / automated checks

- Passwords are never stored in plaintext. Current hashes use a per-password random 16-byte salt and PBKDF2-HMAC-SHA-256.
- Session cookies are HttpOnly, Secure, SameSite=Lax, path-scoped with the __Host- prefix.
- Verification, password-reset and invitation tokens are stored as SHA-256 hashes, not raw tokens.
- Mutating browser endpoints enforce same-origin requests.
- Authentication and email resend endpoints have D1-backed request limits; team invitation creation is limited by both source IP and the authenticated actor account.
- Registration, verification resend, password reset and team invitation email requests have a 10-second provider timeout; undelivered one-time tokens/invitations are invalidated or removed.
- Membership checks are performed for company-scoped calculations and settings.
- D1 composite foreign keys enforce that calculation/customer references belong to the same company.
- Automated checks cover role permissions, cross-company access, registration, password reset and calculation pricing.
- Payment and reversal rows are protected by database triggers against update/delete; orders with payment history cannot be physically deleted.
- Payment creation accepts a client idempotency key backed by a company-scoped unique index, so safe retries can return the original payment.

## Production blocker: password hashing work factor

The Cloudflare Pages/Workers runtime uses PBKDF2-HMAC-SHA-256 with 100,000 iterations because the deployed Workers runtime hard-rejects any value above 100,000. The standalone Node.js pilot runtime now sets a trusted internal runtime marker and uses 600,000 iterations for new registrations and password resets; a successful login upgrades a legacy 100,000-iteration hash using compare-and-swap before issuing the session. The marker is set by the server adapter, not accepted from process environment. This improves the planned Russian-hosting pilot without changing Cloudflare Workers behavior or making existing hashes unverifiable. The Workers runtime still requires a reviewed Argon2id-compatible solution before Production. The runtime error on Workers is:

NotSupportedError: Pbkdf2 failed: iteration counts above 100000 are not supported

This is a runtime compatibility workaround, not the desired final password-storage setting. The unit test that derives 600,000 iterations runs under Node and is not evidence that Cloudflare Workers can derive or verify that hash. Do not set a 600,000-iteration environment override. OWASP currently recommends Argon2id with at least 19 MiB memory, t=2 and p=1; where PBKDF2 is specifically required (for example, FIPS-140 contexts), OWASP lists PBKDF2-HMAC-SHA-256 at 600,000 iterations.

Cloudflare plan implications:
- Cloudflare Workers Free allows 10 ms CPU per HTTP request. Pages Functions use the Workers plan and limits.
- Workers Paid starts at $5 USD/month and includes 30 million CPU milliseconds/month; the default per-request CPU limit is 30 seconds (adjustable up to 5 minutes).
- Argon2id at the OWASP baseline is memory-hard and is expected to need more CPU than the Free limit. Do not silently drop below OWASP parameters merely to keep the Free plan.
- A Workers Paid subscription is the likely infrastructure requirement before moving to standard-cost Argon2id. This is a user billing decision; no plan upgrade has been made.

A candidate for a controlled Preview trial is @hallaxius/argon2w 0.0.2. Its published README documents a Cloudflare Workers compiled-Wasm import and standard Argon2id PHC strings; however, the package is very new and has little public adoption. Treat it as an evaluation candidate only, not as pre-approved production cryptography. Verify source, package integrity, licence, maintenance and test vectors; benchmark on the real Workers plan before selecting it. Do not use the package's experimental low-cost profile for customer accounts.

Before Production:
1. Select and review a Workers-compatible Argon2id implementation and benchmark OWASP-minimum parameters on the actual Cloudflare plan.
2. Version the stored hash format (algorithm and parameters).
3. Make verification support the existing Preview PBKDF2 format during migration, and re-hash at successful login; do not silently make existing hashes unverifiable.
4. Add tests for hash creation, verification, incorrect passwords, malformed hashes, migration, PHC cost bounds and the deployed Workers runtime.
5. Keep login rate limits and benchmark worst-case CPU/memory under concurrent load.

References:
- OWASP Password Storage Cheat Sheet — https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html
- Cloudflare Workers pricing — https://developers.cloudflare.com/workers/platform/pricing/
- Cloudflare Pages Functions pricing — https://developers.cloudflare.com/pages/functions/pricing/
- Cloudflare Workers CPU limits — https://developers.cloudflare.com/workers/platform/limits/
- Argon2w candidate and Cloudflare module import guidance — https://github.com/orgShtora/argon2w

### Node.js pilot password-hash transition

- Cloudflare Workers: PBKDF2-HMAC-SHA-256, 100,000 iterations (compatibility ceiling).
- Standalone Node.js runtime: PBKDF2-HMAC-SHA-256, 600,000 iterations for new passwords.
- Existing 100,000-iteration hashes remain verifiable. On a successful Node.js login, the hash is upgraded to 600,000 with a conditional update that prevents a concurrent password reset from being overwritten; the session insert is bound to the exact verified/upgraded hash.
- The runtime marker is injected internally by `server/http-server.js`; it is not read from user-controlled request data or arbitrary environment configuration.
- This is a staged compatibility improvement, not a final cryptographic approval. Argon2id remains the preferred Production target after a reviewed Workers-compatible implementation is benchmarked and validated.

## Production blocker: end-to-end email verification

The repository contains conflicting historical evidence about Resend: an earlier note records HTTP 403 to a non-owner recipient while the sender was in testing mode, while the Cloudflare setup guide records a verified sender domain on 2026-12-05. Neither record proves the sender's current status or successful delivery from the active Preview configuration. Do not assume the domain is unverified, repeat domain registration, or treat a dashboard setting as proof of end-to-end delivery.

Before Production:
1. Inspect the current Resend sender/domain status and the Preview `EMAIL_FROM` configuration without exposing API keys or other secrets.
2. Use a controlled test mailbox whose owner has explicitly agreed to receive the test message.
3. Send a verification message from the Preview flow and confirm delivery, the exact Preview link origin, token validity/expiry and successful account verification.
4. Test resend and confirm that previous tokens cannot be replayed.
5. If delivery is rejected, resolve the provider's sender/recipient policy; do not bypass verification or use a test sender for customer mail.

Do not send test messages to a personal mailbox without the mailbox owner's permission. Do not paste Resend credentials into chat or commit them to the repository.

## Release gate

Do not merge release candidate PR #17 or change Production branch, bindings, secrets or D1 until all release gates below are closed. The older PR #3 is a separate, divergent foundation branch and must not be merged independently:
- The custom sender domain is verified and email confirmation works end-to-end.
- Registration, login, logout, email verification, resend, invitation and password reset work with the real Preview D1 and Resend.
- Calculations, window-count pricing, history, settings and role permissions are verified end-to-end.
- Tenant isolation is retested with at least two separate test companies.
- Password hashing has been upgraded from the Preview compatibility workaround and reviewed.
- A final review confirms that Production still points to the intended Production D1 and branch.

## Operational blocker: Cloudflare Pages deployment credential

The existing GitHub Actions secret `CLOUDFLARE_API_TOKEN` can verify and apply the isolated Preview D1 migrations, but the same token is not authorized to read/deploy the Cloudflare Pages project. Wrangler returned Cloudflare API authentication error 10000 for `/accounts/<account>/pages/projects/cleaningcalc`. No deployment was performed by that attempt.

The historical integration pipeline separates D1 and Pages credentials:
- `CLOUDFLARE_API_TOKEN` remains the D1 migration token.
- `CLOUDFLARE_PAGES_API_TOKEN` is the optional Pages deployment token. It must have Cloudflare Pages Edit permission for the account/project.
- When the Pages token is absent, the workflow reports a warning and skips Preview deployment and browser E2E rather than repeatedly failing or implying that the site was updated.
- When configured, Wrangler deploys only the explicit non-production branch `integration/saas-order-hardening-v2`; the Pages project production branch remains `main`. The Wrangler Pages configuration selects the Preview D1 binding for non-production branch deployments.

To enable the automated Preview deployment, create a Cloudflare API token with the required Pages Edit permission and save it in GitHub repository Actions secrets as `CLOUDFLARE_PAGES_API_TOKEN`. Never paste the token into chat or commit it to the repository.

## Operational blocker: backup and restore evidence

The repository does not currently define a scheduled D1 backup/export workflow, a retention policy, or an automated restore drill. This is a repository finding only; it does not prove that no backup or Time Travel configuration exists in the Cloudflare account.

Before Production:
1. Confirm which D1 backup and point-in-time recovery features are enabled for the actual Production database in Cloudflare.
2. Record recovery objectives: acceptable data-loss window (RPO) and time to restore service (RTO).
3. Document who can initiate and approve a restore, and how the restored database is validated.
4. Perform a restore into a separate, isolated test D1 database; never test recovery by overwriting Production.
5. Verify tenant isolation, users/memberships, calculations, orders, payments, reversal history and migration compatibility after restore.
6. Keep backup access and exported files restricted; do not commit database exports or customer data to GitHub.

A successful local SQLite migration test is not a backup, and a healthy /api/health response is not proof that data can be restored.

## Migration rollout note

As of 2026-12-13, GitHub Actions run #100 successfully applied and verified migrations 0008–0013 against the dedicated Preview D1 database `cleaningcalc-v2-preview` (database ID `96778c5f-91bb-42ef-ba82-c03cb024cf5a`). The workflow is explicitly restricted to this Preview database and does not target Production. The successful migration job is not a substitute for application-level end-to-end testing of payments, quote creation, revocation and expiry. Production migrations remain unapplied.

## Integration Preview deployment evidence

As of 2026-12-13, commit `b5d5d29fc765135c519cfbc32f982d5518ad96f9` was deployed successfully to the non-production Pages branch alias:
`https://integration-saas-order-harde-a23l.cleaningcalc.pages.dev`.

The deployment workflow verified:
- Preview D1 health returned HTTP 200 with `{"ok":true,"database":"connected"}`.
- Authentication page, calculator route, unauthenticated session response and public quote route smoke checks passed.
- Playwright browser checks passed: guest calculator pricing/window quantity, public quote safe text rendering/company phone link, and expired/revoked quote unavailable state (3 tests passed).
- The earlier browser run exposed a phone-link sanitizer defect; `quote.html` was fixed and the subsequent deployment passed all three browser tests.

This evidence applies only to the integration Preview. It is not a Production release, full account lifecycle test, multi-tenant live-account test, or security certification. Production branch and Production D1 were not changed by this deployment.

## Email sender evidence must be reconfirmed

The repository contains different historical statements about Resend: the Cloudflare setup guide records a verified sender domain on 2026-12-05, while earlier readiness notes describe a testing-mode restriction. Neither document alone proves current end-to-end delivery. Before release, send a fresh verification message to a controlled test mailbox and confirm receipt, link validity and the resulting account/session flow.


## Browser response headers

The Pages `_headers` file now sets `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY` and disables camera, microphone and geolocation through `Permissions-Policy`. These rules protect static Pages assets. Cloudflare Pages `_headers` rules do not apply to responses generated by Pages Functions, so API response headers still require a separately tested middleware approach.

A restrictive Content-Security-Policy has deliberately not been added yet: the current HTML contains inline JavaScript and styles, and an untested CSP could break the calculator or account UI. Before enabling CSP, inventory inline scripts/styles and implement a nonce/hash policy or refactor them, then test all app flows in Preview.


## Authenticated write throttling

Order creation/updates and payment creation/reversal now use the existing D1-backed rate-limit helper. Limits are scoped by company and authenticated user (not only by IP): up to 60 write requests per 15-minute window for each user in each company. Exceeding the limit returns HTTP 429 `too_many_requests`. This reduces accidental loops and abusive repeated writes while leaving ordinary read-only calendar/finance refreshes unaffected. It is an application-level control, not a substitute for edge-level DDoS protection; distributed abuse across many legitimate accounts and database contention still require monitoring.


## Invitation acceptance abuse controls — 2026-12-13

Commit `a7ed750f81fe1ca386c5425fc1954c9c1ee4c139` adds separate D1-backed request limits to team invitation acceptance: 30 requests per source IP and 15 requests per authenticated account per 15-minute window. The account bucket is independent of IP to reduce distributed guessing attempts. Automated API authorization tests cover both limits and the existing invitation acceptance/role-preservation behavior.

GitHub Actions validation run `49144855692` completed successfully: JavaScript syntax, migration/tenant-isolation checks, Cloudflare D1 environment separation and API role authorization all passed. Preview workflow run `49144855687` also completed successfully, applying the Preview migrations, deploying the integration branch, verifying the Preview endpoint and passing browser E2E. These results apply to the isolated Preview environment only; Production was not changed.


## Password hash parser hardening — 2026-12-13

Commit `e2666b9129c4035430d2d86ef2c0ee6223b7cf5b` tightens parsing of the existing Preview PBKDF2 hash format: exact component count and algorithm/work-factor text, canonical base64url character and length checks, and decoded salt/digest length checks. Malformed or oversized stored values fail closed before any session is created. Commit `e027ef5d13b35daa711f98edc49cf16ed4bb3f67` adds malformed-format login tests.

GitHub Actions validation run `49145519498` completed successfully, including all API role authorization tests. Preview workflow run `49145519495` completed successfully, including isolated Preview migrations, deployment, health verification and browser E2E. These runs validate the branch state through the password-hash parser changes; they do not upgrade the underlying PBKDF2 work factor or establish Production readiness.


## Password KDF implementation assessment — 2026-12-13

The existing production-path candidate remains PBKDF2-HMAC-SHA-256 at 100,000 iterations. This is below the OWASP PBKDF2 recommendation and is not considered a final password-storage configuration. No KDF dependency or authentication behavior was changed as part of this assessment.

Candidate review:
- `@noble/hashes` is an actively maintained, MIT-licensed cryptography library with an independent audit claim and Cloudflare Workers compatibility. Its Argon2 implementation is pure JavaScript; the project explicitly warns that JavaScript Argon2 is materially slower than native implementations due to 64-bit arithmetic limitations. It is not selected for production without a real Workers CPU benchmark at OWASP parameters.
- `hash-wasm` provides Argon2id v1.3 in a small bundled WebAssembly module and publishes source/build information and algorithm tests. A Cloudflare-specific fork advertises very low timings only with deliberately weak Argon2 parameters (memory 16 KiB, 4 iterations in the example), which are not suitable password-storage settings and cannot be used as evidence for OWASP-strength parameters. The upstream package still requires a Preview runtime benchmark, pinned-version/source review and test-vector verification before adoption.
- A separate Argon2 service Worker benchmark reports approximately 236 ms median for Argon2id at 64 MiB on Workers Paid. This is useful operational evidence, not an independent security audit or a benchmark of this application's code path.

Decision: do not introduce a custom cryptographic implementation or weaken Argon2 parameters to fit an unmeasured CPU budget. The next implementation spike must pin an upstream `hash-wasm` release, verify its published source and license, run official Argon2id test vectors, and benchmark hash/verify in the actual isolated Preview Worker using at least the OWASP baseline (19 MiB, t=2, p=1). Record CPU time, wall time, memory behavior and error rates. If the Preview plan cannot safely sustain the target, evaluate a separately isolated password-hashing Worker/service binding or a plan change; do not silently downgrade parameters.

Migration design requirements before any rollout:
1. Keep verification support for existing canonical `pbkdf2-sha256$100000$...` hashes.
2. New registrations and password resets use the selected modern KDF only after the Preview benchmark and test vectors pass.
3. On successful login with a legacy PBKDF2 hash, rehash the password and atomically update the stored hash; session creation must happen only after the rehash succeeds or a clearly documented safe fallback is implemented.
4. The parser must strictly allowlist algorithms, versions, parameter bounds, salt length and digest length. Parameters read from the database must never trigger unbounded memory or CPU work.
5. Cover registration, login, reset, invitation registration, legacy migration, malformed encodings, concurrent login upgrades and session revocation with tests.
6. Production rollout requires a backup/restore rehearsal, Preview end-to-end account lifecycle tests and a documented rollback path. Existing password hashes must remain verifiable throughout rollout.

References reviewed: OWASP Password Storage Cheat Sheet; Cloudflare Workers WebAssembly and resource-limit documentation; `hash-wasm` upstream package documentation; `@noble/hashes` Argon2 documentation. These sources establish candidate capabilities and platform constraints, not that any candidate has been validated in this application.


## Release candidate validation — 2026-12-14

The unified release candidate is tracked in draft PR #17. Its current head is `6f72098768ca41135f4265c1ac4c1b14b7f0cdad`. The following GitHub Actions checks completed successfully on that head:

- `Validate SaaS foundation`: JavaScript syntax, migrations/schema and tenant-isolation checks, Cloudflare Preview/Production D1 separation, and API role-authorization tests.
- `Product checks`: JavaScript, HTML and database-schema checks.
- `Preview D1 smoke test`: isolated Preview D1 health, authentication-page/API routing and calculator homepage checks.
- `Release candidate browser tests`: 3 Playwright tests passed against the release-candidate Preview (guest calculator pricing/window quantity; public quote safe text rendering and company phone link; unavailable state for expired/revoked quote).

Important test boundary: the public-quote browser tests stub the public quote API response. They validate browser rendering and client-side safety, but do not prove that a real stored quote token can be created, opened, expired or revoked against D1. The current browser suite also does not exercise a complete authenticated registration/email-verification/login/logout/reset/invitation lifecycle. Those remain explicit release gates.

The release candidate remains a draft PR. No changes were made to `main`, Production Pages configuration, Production D1 or Production secrets by these checks. Do not treat green CI or Preview health as authorization to release.


## Atomic login session creation — 2026-12-14

The release-candidate login path now creates a session with a conditional SQL INSERT ... SELECT that requires the user's stored password hash to still equal the exact hash verified during authentication and requires the email to remain verified. This closes the race where a password reset could complete after password verification but before session insertion. When the legacy hash upgrade compare-and-swap loses to a concurrent reset, login also fails closed rather than creating a session from stale credentials.

Regression coverage was added for both race windows: reset winning during legacy-hash upgrade and reset winning immediately before conditional session insertion. The latest candidate commit is 357e40127aeb51e16dd320b16d9811926328c173. GitHub Actions checks on this exact head completed successfully: JavaScript/HTML/schema checks, tenant-isolation and API-role validation, Preview D1 health, Cloudflare Pages deployment, and browser E2E (3 Playwright tests passed). The Preview and Production D1 isolation check passed; Production was not changed.

These checks are automated branch/Preview evidence, not a substitute for live mail delivery, authenticated end-to-end account lifecycle testing, production-grade password KDF selection, or backup/restore rehearsal. PR #17 remains draft and must not be merged until all release gates are closed.



## Public quote authorization race hardening — 2026-12-14

The public quote API now validates public token syntax before hashing or querying D1. The endpoint accepts only the 43-character base64url representation emitted by `randomToken(32)`; malformed values return the same not-found response without a database lookup. A regression test covers short, long, invalid-character and malformed-length tokens.

Quote creation now repeats the active company membership and manager-role predicate inside the `INSERT ... SELECT` statement. Quote revocation repeats the same predicate inside the `UPDATE ... EXISTS` statement. These database-side conditions close the authorization time-of-check/time-of-use window where a user's manager role could be revoked after the initial request check but before the mutation. Tests assert that both mutations contain the active-membership and allowed-role conditions and remain company-scoped.

A backup branch, `backup/pre-quote-permission-race-2026-12-14`, was created before these changes. The current release-candidate code head is `f5c1b45e01f1e6cf84af77dba92395557eb55fa9`. All five GitHub checks on that exact head completed successfully: Cloudflare Pages Preview deploy, `validate`, `browser-e2e`, `preview-health` and `checks`. The browser suite passed; note that public quote browser rendering still uses a stubbed API response, while quote route unit tests use a mocked D1 interface. Neither is a live D1 end-to-end proof of the complete quote lifecycle.

No Production resources were changed. PR #17 remains draft. Remaining release gates are unchanged: real email delivery confirmation, authenticated account/invitation lifecycle on Preview D1, two-company/all-role tenant-isolation exercise, Workers-compatible password KDF benchmark and selection, and isolated D1 backup/restore rehearsal.

## Release candidate verification — 2026-12-14

The release candidate branch is `integration/saas-release-candidate`; PR #17 targets `main` and remains Draft. On commit `d359859efb6b6246792c37fa20d436016f140da1`, all five PR checks completed successfully:

- Cloudflare Pages
- validate
- browser-e2e
- checks
- preview-health

The Preview health workflow now targets the release-candidate Preview alias `https://integration-saas-release-can.cleaningcalc.pages.dev`, rather than the obsolete `feature-saas-foundation` alias. This check confirms the expected Preview health response, authentication page and calculator route. Browser E2E covers guest calculator pricing/window quantity and public quote rendering/expired-link UI; the quote API in browser E2E is stubbed, so this is not a full live-D1 quote lifecycle test.

The checks above are commit-specific automated evidence. They do not prove live email delivery, a successful backup restore, Production readiness, or sufficient password-hash work factor. The release gates in this document remain open. No Production merge, deployment, binding change or Production data operation was performed.

## Current release-candidate status — 2026-12-14

The active release candidate is PR #17, branch `integration/saas-release-candidate`. The current head after the Preview URL alignment is `c21bbd203ccdcd519fb1f2c34573f8d1f0cfdceb`. All five required checks on this exact commit completed successfully: Cloudflare Pages, validate, browser-e2e, preview-health and checks. The browser suite passes against the current release-candidate Preview alias:

`https://integration-saas-release-can.cleaningcalc.pages.dev`

The quote browser tests still stub the public quote API response. They verify safe rendering and the unavailable-link UI, but do not exercise live quote creation, D1 token lookup, expiry or revocation end to end. The SQL schema tests and API unit tests provide additional coverage, not a substitute for that live Preview flow.

The following release gates remain open and must not be described as completed:
- Password KDF: current PBKDF2-HMAC-SHA-256 work factor is 100,000, below the desired OWASP baseline. No approved Workers-compatible Argon2id implementation has yet passed the required deployed-runtime benchmark.
- Email: repository records conflict about the sender's verification/testing status. A controlled end-to-end verification email has not been evidenced in this release record.
- Recovery: no isolated D1 backup restore rehearsal or documented RPO/RTO evidence is recorded.
- Account lifecycle and tenant isolation: full authenticated Preview testing across registration, verification, invitations, recovery, multiple companies and all roles remains outstanding.
- Quote lifecycle: real Preview D1 creation, public retrieval, expiry and revoke test remains outstanding.

Workflow scope note: PR validation checks and Preview deployment are distinct from the historical branch-push migration workflow. Do not infer that a migration or deployment ran merely because a PR check passed; inspect the specific run and its target. The current candidate remains a draft. No merge to `main`, Production deployment, Production D1 migration, billing change, secret change or real-customer-data operation is authorized by these checks.



## Quote lifecycle SQL coverage and current CI — 2026-12-14

The release-candidate schema check now executes the public quote retrieval SELECT against a freshly migrated SQLite database using isolated fixtures. It verifies that an active, unexpired token resolves; expired and revoked token hashes do not resolve; and the public projection does not include the customer's phone number. The same schema check executes the quote share and revoke SQL predicates against the migrated schema, including the manager-role removal case. This is stronger than a mocked D1 unit test, but it is still a local SQLite migration/SQL integration check—not a live Cloudflare D1 endpoint test and not proof of deployed API behavior.

On release-candidate commit `60754e3094e80e4959f371e746b9cfcd6c85b86a`, all five PR #17 checks completed successfully: Cloudflare Pages, validate, preview-health, checks and browser-e2e. The Preview health and browser jobs target the current release-candidate alias `https://integration-saas-release-can.cleaningcalc.pages.dev`. Browser quote rendering still stubs the API response. The live Preview D1 quote create/open/expire/revoke journey remains a release gate.

The candidate remains draft PR #17. This validation did not merge to `main`, change Production bindings or D1, alter secrets, incur billing, or touch real customer data. Other release gates remain open: OWASP-strength password KDF selection and deployed-runtime benchmark, controlled end-to-end email delivery, authenticated account lifecycle and multi-tenant/all-role testing, and isolated D1 backup/restore rehearsal.


## Quote-link role coverage and UI stale-response protection — 2026-12-14

The quote API regression suite now explicitly confirms that both administrator and manager roles can create public links, and that quote creation fails closed when the initial role read succeeds but the guarded SQL INSERT affects zero rows after a permission change. The schema-level SQL check also covers the active-manager predicate and retrieval lifecycle.

The company workspace quote-link list now increments its request generation before checking the current company/role, invalidating any earlier response before the list can be rendered. It clears the previous list when the current context is not authorized and handles request failures with a safe retry state instead of leaving an unhandled rejection. This is client-side stale-response protection; the API's company/role checks remain the actual authorization boundary.

On commit `658b17d28be98afd0242c9783d311e7da25e19c5`, all five PR #17 checks completed successfully: Cloudflare Pages, validate, checks, preview-health and browser-e2e. The Preview health and browser tests passed. Browser E2E still does not authenticate a company user or exercise real quote creation/revocation against live D1. No Production resources were changed.


## Tenant-scoped payment aggregates and quote management browser coverage — 2026-12-14

The order list and finance outstanding-balance queries now constrain payment aggregation to the requested `company_id` inside the aggregate subquery, instead of aggregating every tenant's payment rows and filtering only in the outer query. Regression tests assert the tenant predicate and its bind values. This preserves existing results while reducing unnecessary cross-tenant scans as the service grows.

The History workspace layout now makes both history and public quote-link cards span the full desktop grid; the quote-link card previously occupied a single narrow grid column. The browser suite now exercises a manager opening History immediately while the initial session request is still pending, then confirms the company quote link is visible and can be revoked; the revoked status replaces the active link and the revoke action disappears.

On current release-candidate commit `12ddd5c9153059cd3557ffdb4b24b94cffe54f9d`, all five PR #17 checks completed successfully: Cloudflare Pages, validate, checks, preview-health and browser-e2e. The browser suite passed all four tests, including the new quote-link management scenario. This test uses mocked account and quote API responses; it verifies the UI flow, not live D1 quote creation/retrieval/revocation.

PR #17 remains draft. These changes and checks did not merge to `main`, change Production bindings or D1, alter secrets, incur billing, or touch real customer data. Outstanding release gates remain password KDF benchmark/selection, controlled email delivery, full authenticated lifecycle and multi-tenant/all-role testing, live Preview D1 quote lifecycle, and isolated D1 backup/restore rehearsal.


## Argon2id Workers candidate re-review — 2026-12-14

The current public `argon2w` repository describes a PHC-reference Argon2id implementation compiled to a standalone SIMD Wasm module and documents a Cloudflare Workers import via a pre-compiled `WebAssembly.Module`. Cloudflare's current Wrangler documentation confirms that `.wasm` imports are loaded as compiled Wasm modules by default, so the deployment model is technically compatible in principle; this removes the earlier concern that all Wasm compilation must occur dynamically at request time. This does not establish that the package is safe or fast enough for this application.

Candidate review findings:
- The repository is very young (six commits and two GitHub stars at review time) and has no independent security audit evidence identified. Its source is based on the PHC reference implementation and the repository declares Apache-2.0, but that is not a security certification.
- The repository README contains an identity mismatch: installation examples use `@hallaxius/argon2w`, while the repository's npm link points to `@shtora/argon2w`. Public package indexes show distinct package names/releases (`@hallaxius/argon2w` 0.0.2 and `@shtora/argon2w` 0.1.0). Do not add either dependency until the exact package owner, tarball integrity, provenance, source commit and version are reconciled.
- The documented standard profile is Argon2id v=19, m=19,456 KiB, t=3, p=1, 16-byte salt and 32-byte tag. This exceeds the OWASP baseline of m=19 MiB, t=2, p=1. A custom t=2 profile should be benchmarked alongside the package's standard t=3 profile; never use its 2 MiB experimental profile for account passwords.
- The README reports one Free-plan measurement at its 2 MiB experimental profile taking 11 ms CPU against a 10 ms limit. That is not a measurement of the OWASP-strength profile, but it is a warning that Free-plan CPU limits are likely insufficient. It is not evidence that the standard profile works on Free or Paid.
- The library documents PHC cost caps for verification. The application must set explicit low maximums matching the chosen policy and must independently validate Argon2 version, exact m/t/p bounds and a 32-byte tag: the documented `needsRehash` and `assessRehash` helpers do not inspect tag length.

Decision: keep PBKDF2 100,000 as a known Preview-only compatibility workaround; do not silently ship the experimental profile or deploy an unverified package. Before adoption, reconcile package identity and inspect the exact npm tarball/source, pin its integrity, run official Argon2id test vectors and malformed-PHC tests, then benchmark hash and verify on the actual isolated Cloudflare Workers plan at m=19,456 KiB/t=2/p=1 and m=19,456 KiB/t=3/p=1. Record CPU time, wall time, concurrency, memory behavior and CPU-limit failures. A Paid plan upgrade or separate hashing service is a billing/architecture decision and requires approval before any purchase or production rollout.

References reviewed:
- Argon2w source and README — https://github.com/orgShtora/argon2w
- Cloudflare Wrangler Wasm bundling — https://developers.cloudflare.com/workers/wrangler/bundling/
- Cloudflare Wasm runtime — https://developers.cloudflare.com/workers/runtime-apis/webassembly/
- OWASP Password Storage Cheat Sheet — https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html


## Live Preview D1 quote lifecycle and hosted PBKDF2 ceiling — 2026-12-14

The release-candidate CI now runs a live integration test against the explicitly configured Preview D1 database `cleaningcalc-v2-preview` (ID `96778c5f-91bb-42ef-ba82-c03cb024cf5a`) and Preview host `https://integration-saas-release-can.cleaningcalc.pages.dev`. The test creates a uniquely named temporary company, verified test user, owner membership, calculation and session; calls the real quote-share API; opens the resulting public link against the deployed Pages Function and D1; confirms the public payload omits the customer's phone; calls the real revoke API and confirms the link returns 404; then creates a second link, expires it in Preview D1 and confirms it also returns 404. The script cleans up its temporary quote links, calculation, session, company settings, membership, user and company in a `finally` block. The test is hard-pinned to the Preview account/database IDs and refuses to run against any other URL or database. It does not read or modify Production data.

The live D1 quote lifecycle check completed successfully on release-candidate commit `4f6ec61e98f66e910c42d16afc9e96fcfb213987`. All six PR #17 checks on this head completed successfully: Cloudflare Pages, validate, checks, preview-health, browser-e2e and live-preview-quote-lifecycle. This closes the Preview quote lifecycle gate for the tested owner path; it does not replace multi-company/all-role testing or Production verification.

The hosted Workers PBKDF2 configuration was also hardened: `configuredPasswordIterations()` now always selects 100,000 iterations and ignores `PASSWORD_HASH_ITERATIONS=600000`, because the deployed Workers runtime rejects the higher work factor and would otherwise break registration, password reset and login hash upgrades. Regression tests cover the override. This is a runtime-compatibility safeguard, not a final security posture: 100,000 remains below the desired OWASP password-storage baseline. No 600,000-iteration setting or secret was changed in Cloudflare, and no new 600,000-iteration hashes should be created for hosted Workers until a compatible KDF is benchmarked and deployed.

Remaining release gates: select and benchmark an approved Workers-compatible Argon2id implementation (or approved separate hashing service), confirm end-to-end email delivery using an authorized test mailbox, complete authenticated registration/verification/invitation/recovery and multi-company/all-role Preview testing, and document RPO/RTO plus the operational backup/recovery runbook; the isolated D1 export/restore rehearsal has now passed. PR #17 remains draft; no merge to `main`, Production D1 operation, secret change, billing change or Production deployment was performed.


## Expanded live Preview authentication and all-role quote authorization — 2026-12-14

Two isolated live integration jobs now run against the release-candidate Preview host and the exact Preview D1 ID. Both use a D1-only Cloudflare token, generate unique synthetic fixtures, refuse to run unless the Preview URL/account/database IDs match the pinned values, and clean up their test records in `finally` blocks. Production D1 is not targeted.

The live authentication job passed these deployed API flows against Preview D1:
- Verify a seeded owner email-verification token and receive a session.
- Read the authenticated owner session and company membership.
- Complete a password reset, confirm existing sessions are revoked, reject the old password and accept the new password through the deployed Workers PBKDF2 100,000-iteration path.
- Log out and confirm the session no longer authenticates.
- Verify an invited staff member using a verification token bound to a real Preview invitation, activate the manager membership and receive a session.
- Confirm the invited manager can read their own company's settings but receives 403 for another company's settings.

The live quote job passed the full deployed role/tenant matrix against Preview D1:
- Owner, administrator and manager can create and revoke quote links in their own company.
- Executor cannot create or revoke quote links.
- A manager from company A cannot share a calculation or revoke a link belonging to company B.
- A public link opens only while active and unexpired; revoked and expired links return the generic 404 response.
- The public payload contains the company contact but omits the customer's phone number.

These jobs seed verification/reset/invitation tokens directly into isolated test rows; they do not send real email. They therefore validate the deployed token-consumption and account/session transitions, not Resend delivery, registration email delivery, resend behavior or invitation-email delivery. The tests cover tenant isolation for the exercised settings and quote endpoints, not every API route under every role.

On release-candidate commit `7f498f4911dc2d5d58940101aa9904e70dc954e1`, all seven checks completed successfully: Cloudflare Pages, preview-health, checks, validate, browser-e2e, live-preview-auth-lifecycle and live-preview-quote-lifecycle. The JavaScript syntax workflow also checks operational `.mjs` scripts and inline scripts in `index.html`, `auth.html` and `quote.html`.

Still open before Production: an approved Workers-compatible password KDF that meets the desired security baseline; controlled end-to-end Resend delivery to an authorized mailbox; registration, resend and invitation creation/email flows through the real provider; broader API-wide tenant/role testing; and a documented RPO/RTO and operational recovery runbook following the successful isolated D1 export/restore rehearsal. PBKDF2 100,000 is a hosted-runtime compatibility workaround, not a final password-storage setting. PR #17 remains draft and no Production resources were changed.

## Isolated D1 export/restore rehearsal and Time Travel metadata — 2026-12-14

The release-candidate CI completed an isolated D1 backup/restore rehearsal successfully. It created two temporary D1 databases in the Western Europe region, applied all 13 project migrations to the source, inserted synthetic records for two tenants and their users, memberships, settings, customers, calculations, orders, events, payments, reversals, public quote links and authentication records, then exported schema and data separately and imported both into the second database.

The restore was checked against the source using an exact data snapshot and schema comparison:
- 2 synthetic tenants and all expected authentication, customer, calculation, order, payment, reversal and quote rows were preserved.
- 48 schema objects matched between source and restored databases.
- All six immutable-ledger and calculation-snapshot triggers survived.
- SQLite foreign-key check returned zero violations.
- Both temporary D1 databases were deleted by the job cleanup.

Schema and data are exported separately so the referenced unique indexes are created before rows that rely on composite foreign keys are imported. The rehearsal uses synthetic data and temporary databases; it validates the export/import process and schema integrity but is not a restore of Production data.

The Preview D1 read-only recovery check also completed successfully and returned a current Cloudflare Time Travel bookmark. No in-place Time Travel restore was run against the existing Preview database, because that operation overwrites the selected database state.

An operational draft now exists at docs/RECOVERY_RUNBOOK.md. It proposes RPO 1 minute and RTO 4 hours, explicitly pending owner approval; actual Production database version, plan retention and bookmark have not been inspected. Remaining decisions are approval of the targets, confirmation of Production Time Travel eligibility, and whether to fund/configure an independent export archive with a defined cadence, retention and owner. No Production database, bindings, secrets or deployments were changed.



## Russian personal-data localization — additional Production blocker — 2026-12-14

The product is intended for Russian cleaning companies and stores customer names/phones/cities, employee names/emails, calculation contact snapshots and order records. Article 18(5) of 152-FZ, as amended by Federal Law 23-FZ and effective from 2025-07-01, restricts the initial collection and other listed operations on personal data of Russian citizens using databases located outside Russia, subject to statutory exceptions. Applicability and any exception require review by qualified Russian counsel for the actual operator, processor and data flows.

Cloudflare's current D1 data-location documentation lists EU, US and FedRAMP as supported D1 jurisdictions; Russia is not listed. A D1 location hint such as Western Europe is not Russian data residency. Cloudflare Regional Services may constrain supported request processing/Workers execution to a region, but it does not change where a D1 database stores data. The current Preview and Production D1 physical locations/jurisdictions have not been verified. The read-only Preview bookmark check is not evidence of Russian residency. The temporary backup/restore test databases used synthetic data only.

Until this gate is closed, treat the current Cloudflare D1 stack as Preview/development infrastructure only for the Russian market. Do not onboard real Russian customer personal data into it. The likely technical direction is to move the primary database and PII-processing API to a verified Russian data center, then review any CDN, edge, email, logging, analytics and backup data flows. This is not an approved migration; no paid hosting resource or Production change has been made.

Technical/legal assessment: see [docs/RUSSIAN_PERSONAL_DATA_COMPLIANCE.md](RUSSIAN_PERSONAL_DATA_COMPLIANCE.md). References: [152-FZ Article 18](https://www.consultant.ru/document/Cons_doc_LAW_61801/cbf4e15b7c330f9372e876cdf2bc928bad7950ef/), [Cloudflare D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/), [Cloudflare Workers Regional Services](https://developers.cloudflare.com/data-localization/how-to/workers/).


## Russian hosting migration and product launch gates — 2026-12-15

A preliminary Russian hosting shortlist and migration architecture are documented in [docs/RUSSIAN_HOSTING_MIGRATION_PLAN.md](RUSSIAN_HOSTING_MIGRATION_PLAN.md). No provider has been selected, no hosting account/server has been purchased, and no data has been migrated. The shortlist is indicative only; the physical location of primary storage, backups, logs and support records must be confirmed in writing before any provider is approved. The current budget target is 1,500 ₽/month including hosting; independent backup storage must not be silently omitted if it exceeds the budget.

The initial migration proposal preserves SQLite-compatible SQL and the existing Pages Functions handler logic behind a Node.js 22 runtime and a D1-compatible adapter. This is a proposed low-refactor pilot architecture, not implemented code. Adapter correctness must specifically preserve D1 atomic batch behavior, changes() semantics, foreign keys, unique indexes and immutable ledger/snapshot triggers. PostgreSQL remains a later scale option requiring a deliberate SQL/data-access migration.

A Russian-market marketing page is now available at /landing.html, with a registration CTA that resolves to the canonical Pages /auth?mode=register route. Browser E2E validates the 390px mobile layout and registration-tab behavior; the latest commit's CI result must be checked before treating the test as green.

SaaS subscription billing is not implemented. Existing order payments are a separate operational ledger for cleaning companies, not subscription payments to this SaaS. Plan prices, entitlements, seller legal status and payment provider remain unapproved; see [docs/BILLING_ARCHITECTURE.md](BILLING_ARCHITECTURE.md).

The localization gate remains open: do not onboard real Russian customer personal data into the current Cloudflare D1 environment. The Russian-hosted target, provider terms, legal review, real email delivery, stronger password KDF and wider API role matrix remain release blockers. PR #17 stays draft; no Production resources, DNS, secrets or billing have been changed.

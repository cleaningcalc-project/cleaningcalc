# КлинингКальк 2.0 — security readiness notes

This is an engineering checklist for the current Preview branch. It is not a security certification and does not authorize a Production release.

## Verified in Preview / automated checks

- Passwords are never stored in plaintext. Current hashes use a per-password random 16-byte salt and PBKDF2-HMAC-SHA-256.
- Session cookies are HttpOnly, Secure, SameSite=Lax, path-scoped with the __Host- prefix.
- Verification, password-reset and invitation tokens are stored as SHA-256 hashes, not raw tokens.
- Mutating browser endpoints enforce same-origin requests.
- Authentication and email resend endpoints have D1-backed request limits.
- Membership checks are performed for company-scoped calculations and settings.
- D1 composite foreign keys enforce that calculation/customer references belong to the same company.
- Automated checks cover role permissions, cross-company access, registration, password reset and calculation pricing.
- Payment and reversal rows are protected by database triggers against update/delete; orders with payment history cannot be physically deleted.
- Payment creation accepts a client idempotency key backed by a company-scoped unique index, so safe retries can return the original payment.

## Production blocker: password hashing work factor

The current Preview implementation uses PBKDF2-HMAC-SHA-256 with 100,000 iterations because Cloudflare Workers Web Crypto rejected 310,000 iterations with:

NotSupportedError: Pbkdf2 failed: iteration counts above 100000 are not supported

This is a runtime compatibility workaround, not the desired final password-storage setting. OWASP currently recommends Argon2id with at least 19 MiB memory, t=2 and p=1; where PBKDF2 is specifically required (for example, FIPS-140 contexts), OWASP lists PBKDF2-HMAC-SHA-256 at 600,000 iterations.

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

## Production blocker: verified email sender

Resend rejected delivery to a non-owner recipient with HTTP 403 because the current sender is still in testing mode. To allow mail to customers:
1. Complete registration of cleaningcalc.ru at Beget.
2. Verify a sender domain (preferably a mail subdomain) in Resend.
3. Add the exact DNS records supplied by Resend in Beget DNS.
4. Set the Preview EMAIL_FROM to an address on that verified domain.
5. Send and verify an end-to-end confirmation email before considering Production settings.

Do not use the test sender for real customer mail and do not bypass mailbox ownership verification.

## Release gate

Do not merge PR #3 or change Production branch, bindings, secrets or D1 until:
- The custom sender domain is verified and email confirmation works end-to-end.
- Registration, login, logout, email verification, resend, invitation and password reset work with the real Preview D1 and Resend.
- Calculations, window-count pricing, history, settings and role permissions are verified end-to-end.
- Tenant isolation is retested with at least two separate test companies.
- Password hashing has been upgraded from the Preview compatibility workaround and reviewed.
- A final review confirms that Production still points to the intended Production D1 and branch.

## Operational blocker: Cloudflare Pages deployment credential

The existing GitHub Actions secret `CLOUDFLARE_API_TOKEN` can verify and apply the isolated Preview D1 migrations, but the same token is not authorized to read/deploy the Cloudflare Pages project. Wrangler returned Cloudflare API authentication error 10000 for `/accounts/<account>/pages/projects/cleaningcalc`. No deployment was performed by that attempt.

The integration pipeline now separates D1 and Pages credentials:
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


## Argon2id host preflight result — 2026-12-13

The isolated spike PR #16 pins `hash-wasm` 4.13.0 and adds a host-runtime-only preflight. GitHub Actions run #49147872124 completed successfully on Node.js 22:
- Argon2id v1.3, m=19456 KiB, t=2, p=1, 32-byte output.
- Hash operation: 276.10 ms on the GitHub-hosted runner.
- Verification operation: 52.98 ms on the GitHub-hosted runner.
- Correct password accepted; incorrect password rejected.
- Encoded output reports `$argon2id$v=19$m=19456,t=2,p=1`.

This confirms the pinned dependency installs and its basic hash/verify path works in Node.js. These timings are not Cloudflare Workers CPU measurements, do not prove compatibility with the deployed Pages runtime, and do not establish that the current Cloudflare plan can sustain the OWASP baseline. No authentication code or Production resource was changed. PR #16 remains a draft pending a Workers-runtime benchmark and independent test-vector review.


## Isolated workerd benchmark harness — 2026-12-13

A non-production benchmark harness has been added on the dedicated spike branch. It uses a separate Wrangler configuration with no D1 bindings and a standalone Worker entrypoint. The CI job starts Wrangler's local workerd runtime and calls the benchmark route, which performs Argon2id hash and verify at 19 MiB, t=2, p=1, confirms the correct password and rejects an incorrect one. The route is not part of the application Pages Functions and is not deployed to the public application. Local workerd results are still not a hosted Workers CPU-limit/plan benchmark; a separate authenticated, short-lived deployment experiment would be needed to establish hosted behavior.


## workerd compatibility finding — 2026-12-13

The isolated Wrangler/workerd benchmark did not pass. The host Node.js preflight succeeds, but the Worker runtime rejects the library's dynamic WebAssembly compilation with `WebAssembly.compile(): Wasm code generation disallowed by embedder`; the benchmark endpoint returns HTTP 500. This is a genuine runtime compatibility blocker for the current `hash-wasm` integration pattern. Do not deploy this dependency into the authentication Worker and do not try to bypass the runtime's WebAssembly security restriction.

The next investigation is to determine whether Cloudflare's supported static Wasm-module binding can load this library's binary without runtime compilation, or whether a maintained pure-JavaScript Argon2id implementation can run within the Worker CPU budget. Any option must pass test vectors and a local workerd benchmark before a separate hosted Preview experiment. No production authentication code has been changed.


## Pure-JavaScript Argon2id candidate evaluation — 2026-12-13

Because the current `hash-wasm` code path dynamically compiles WebAssembly and is rejected by Workers, the spike now evaluates `@noble/hashes` 2.5.0, whose Argon2id implementation is pure JavaScript and whose package metadata declares Cloudflare Workers support and MIT licensing. The library documentation explicitly cautions that JavaScript Argon2 is slow due to 64-bit arithmetic limitations and suggests Scrypt instead. This is a candidate for a controlled benchmark only, not an approved production KDF. The updated preflight and workerd harness use the same Argon2id parameters and compare derived values for correct/wrong passwords. Await the latest CI run before interpreting any timings; if CPU use is excessive or requests risk exceeding the Worker budget, reject this approach rather than lowering the security parameters without a threat-model review.


### Local workerd benchmark result

CI run `49148511233` completed successfully on 2026-12-13 using `@noble/hashes` 2.5.0. Host preflight: hash 119.94 ms, repeat derivation 86.03 ms. Local workerd: hash 146 ms, repeat derivation 103 ms. Correct-password comparison passed and wrong-password comparison was rejected. This proves that the pure-JavaScript implementation executes in the local workerd harness; it does not prove hosted Workers CPU usage, production suitability, independent test-vector correctness, or acceptable latency under real load.

The upstream project itself warns that Argon2 is slow in JavaScript and suggests Scrypt. Therefore this candidate remains unapproved for production. Before any authentication migration, add independent RFC 9106 known-answer tests, compare Cloudflare CPU-time metrics in an isolated hosted environment, review memory/concurrency behavior, and test password-hash upgrade-on-login while preserving legacy PBKDF2 verification.


## Reassessment of pure-JavaScript Argon2id — 2026-12-13

The RFC 9106 §5.3 known-answer vector now passes in CI, as does wrong-password rejection. However, the current `@noble/hashes` project documentation explicitly warns that Argon2 is slow in JavaScript and recommends Scrypt; its published Argon2 scope is not covered by the cited historical Cure53 audit. A local workerd wall-clock result around 161 ms must not be confused with billed Worker CPU time. Independent reports describe extremely high CPU use for pure-JavaScript Argon2 in Workers. Therefore this candidate is not approved for production authentication, despite the passing known-answer test.

The isolated Worker benchmark has been repurposed to test the native Workers WebCrypto PBKDF2-HMAC-SHA-256 implementation at 600,000 iterations (OWASP's FIPS-oriented work factor). This is an evaluation only. The existing production code currently uses PBKDF2 at 100,000 iterations due previously observed runtime behavior; no production code or stored password hashes are changed by this experiment. If 600,000 iterations are unsupported or exceed practical resource/latency limits, investigate a separately deployed, audited native Argon2id service or statically bound WASM module rather than weakening parameters.


### Native WebCrypto PBKDF2 benchmark — 2026-12-13

CI run `49150932290` passed the RFC 9106 Argon2id known-answer tests and the local Workerd benchmark for native WebCrypto PBKDF2-HMAC-SHA-256 at 600,000 iterations. The Workerd endpoint measured approximately 80 ms for derivation and 81 ms for a repeat derivation, accepted the correct password and rejected the wrong password. This is local wall-clock timing, not a hosted Workers CPU-time measurement or production capacity guarantee. The result indicates that the native WebCrypto path can execute at the OWASP FIPS-oriented iteration count in local Workerd, and is a more promising compatibility candidate than pure-JavaScript Argon2id.

Production migration remains pending. The current integration implementation creates and verifies only `pbkdf2-sha256$100000$...` hashes. A safe migration must continue verifying existing 100,000-iteration hashes, create new hashes at the approved stronger work factor, and upgrade a legacy hash only after a successful login. Use a compare-and-swap database update against the exact old hash to avoid racing password resets or concurrent logins. Do not change registration/reset/login until tests cover legacy verification, new hash verification, malformed hash rejection, wrong password, concurrent reset/login, and session revocation semantics. A hosted Preview benchmark and observed Cloudflare CPU-time metrics are still required before enabling the higher work factor in production.

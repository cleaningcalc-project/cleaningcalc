# Password Hash Runtime Compatibility — Release Gate

**Status:** migration rule documented; no account hashes or databases were changed.

## Current behavior

The authentication library supports PBKDF2-HMAC-SHA256 with two explicit work factors:

- Cloudflare Workers: 100,000 iterations. The deployed Workers runtime currently rejects a higher PBKDF2 iteration count.
- Standalone Node runtime: 600,000 iterations.

The Node HTTP adapter opens its own SQLite database through `SQLITE_PATH`; Cloudflare Pages uses its separately configured D1 database. These are distinct persistence environments in the current architecture. A password hash created in one environment is not automatically visible in the other.

The Node login path upgrades a 100,000-iteration hash to 600,000 only after successful password verification, using compare-and-swap. Node registration and password reset create 600,000-iteration hashes. Workers registration and password reset create 100,000-iteration hashes.

## Non-negotiable migration rule

**Never import a 600,000-iteration password hash into a deployment that verifies passwords using the current Cloudflare Workers implementation.** Such a hash cannot be verified by that runtime and would lock its account out of login.

Do not solve this by weakening Node hashing or by silently reducing an existing hash's work factor.

## Safe migration sequence

1. Keep Cloudflare Preview and the Node SQLite pilot as separate environments with synthetic/test accounts only.
2. Before moving any real account records, select one authentication runtime for the target environment. The preferred target is the Node runtime in the Russian-hosted application, where 600,000 iterations are supported.
3. Move the complete authentication data set and its related records together: users, sessions (preferably revoke all sessions during cutover), email verification tokens, password reset tokens, memberships and invitations. Preserve user IDs and relational constraints.
4. Keep the target auth service on Node for registration, login, verification and password reset. Do not route any of these endpoints back to the current Workers PBKDF2 verifier.
5. For existing 100,000-iteration hashes, retain compatibility at first. On successful login, upgrade the hash to 600,000 using the existing compare-and-swap guard. Alternatively, require a password reset through the target Node runtime.
6. Confirm all migrated hashes are in an explicitly supported format and that no 600,000-iteration hashes are present in any Workers-backed database or runtime.
7. Test login, reset, session revocation, invitation acceptance, concurrent login/reset and rollback using synthetic accounts before any production cutover.
8. Keep the source database unchanged and read-only during the migration rehearsal. Production cutover requires a separate approved maintenance window and verified backups.

## Cutover verification

- [ ] Source and target database identities and locations are recorded; no environment is assumed to share storage.
- [ ] Target authentication endpoints all execute in the Node runtime.
- [ ] 100,000-iteration legacy hashes can be verified and upgraded after a successful login.
- [ ] 600,000-iteration hashes can be verified by the target runtime.
- [ ] No target request can fall back to a Workers endpoint for password verification.
- [ ] Sessions are revoked or deliberately migrated under an approved policy.
- [ ] Verification and reset tokens are either deliberately migrated with expiry intact or invalidated and reissued.
- [ ] Invitation and membership state remains consistent.
- [ ] Restore and rollback rehearsals pass on isolated synthetic data.

## Security notes

- Password hashes are credential material. Never log, export to reports, paste into support tickets, or include them in test output.
- Never migrate plaintext passwords.
- A successful login is the only point at which the current application may transparently upgrade a legacy hash.
- Do not automatically lower PBKDF2 iterations to make a hash portable to a weaker runtime.
- This document does not authorize exporting account data, changing production authentication routing, or performing a live migration.

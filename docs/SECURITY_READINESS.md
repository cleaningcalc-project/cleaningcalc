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

## Production blocker: password hashing work factor

The current Preview implementation uses PBKDF2-HMAC-SHA-256 with 100,000 iterations because Cloudflare Workers Web Crypto rejected 310,000 iterations with:

NotSupportedError: Pbkdf2 failed: iteration counts above 100000 are not supported

This is a runtime compatibility workaround, not the desired final password-storage setting. OWASP currently recommends Argon2id with at least 19 MiB memory, t=2 and p=1; where PBKDF2 is specifically required (for example, FIPS-140 contexts), OWASP lists PBKDF2-HMAC-SHA-256 at 600,000 iterations.

Before Production:
1. Select and benchmark an Argon2id implementation that works inside Cloudflare Workers, or another approved password KDF that meets the intended security target.
2. Version the stored hash format (algorithm and parameters).
3. Make verification support the previous Preview hash format during migration, and re-hash at successful login where appropriate; do not silently make existing hashes unverifiable.
4. Add tests for hash creation, verification, incorrect passwords, malformed hashes, migration and the supported Workers runtime.
5. Keep login rate limits and benchmark worst-case CPU/memory under concurrent load.

Reference: OWASP Password Storage Cheat Sheet — https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html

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
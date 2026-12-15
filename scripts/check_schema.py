from pathlib import Path
import sqlite3

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = sorted((ROOT / "migrations").glob("*.sql"))

if not MIGRATIONS:
    raise SystemExit("No SQL migrations found")

connection = sqlite3.connect(":memory:")
connection.execute("PRAGMA foreign_keys = ON")

for migration in MIGRATIONS:
    connection.executescript(migration.read_text(encoding="utf-8"))

tables = {
    row[0]
    for row in connection.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
    )
}
required = {
    "companies",
    "users",
    "company_memberships",
    "sessions",
    "invitations",
    "company_settings",
    "customers",
    "calculations",
    "email_verification_tokens",
    "auth_rate_limits",
    "password_reset_tokens",
    "orders",
    "order_events",
    "order_payments",
    "order_payment_reversals",
    "public_quote_links",
    "subscription_plans",
    "company_subscriptions",
    "subscription_events",
}
missing = required - tables
if missing:
    raise SystemExit(f"Missing tables: {sorted(missing)}")

subscription_columns = {row[1] for row in connection.execute("PRAGMA table_info(company_subscriptions)")}
for required_column in ("provider_event_at", "last_provider_event_id"):
    if required_column not in subscription_columns:
        raise SystemExit(f"Missing company_subscriptions.{required_column} event-ordering cursor")

# Seed two tenants and ensure a calculation cannot reference another tenant's customer.
connection.execute("INSERT INTO companies (id, name) VALUES ('company-a', 'Company A')")
connection.execute("INSERT INTO companies (id, name) VALUES ('company-b', 'Company B')")
connection.execute(
    "INSERT INTO users (id, email, password_hash) VALUES ('user-a', 'a@example.test', 'hash-a')"
)
connection.execute(
    "INSERT INTO users (id, email, password_hash) VALUES ('user-b', 'b@example.test', 'hash-b')"
)
connection.execute(
    "INSERT INTO company_memberships (company_id, user_id, role) VALUES ('company-a', 'user-a', 'owner')"
)
connection.execute(
    "INSERT INTO company_memberships (company_id, user_id, role) VALUES ('company-b', 'user-b', 'owner')"
)
# One account may belong to multiple companies; membership changes must stay tenant-local.
connection.execute(
    "INSERT INTO company_memberships (company_id, user_id, role) VALUES ('company-b', 'user-a', 'manager')"
)
if connection.execute(
    "SELECT COUNT(*) FROM company_memberships WHERE user_id = 'user-a' AND is_active = 1"
).fetchone()[0] != 2:
    raise SystemExit("A user could not hold active memberships in two companies")
connection.execute(
    "UPDATE company_memberships SET is_active = 0 WHERE company_id = 'company-a' AND user_id = 'user-a'"
)
if connection.execute(
    "SELECT is_active FROM company_memberships WHERE company_id = 'company-b' AND user_id = 'user-a'"
).fetchone() != (1,):
    raise SystemExit("Deactivating one company membership affected another company")
connection.execute(
    "UPDATE company_memberships SET is_active = 1 WHERE company_id = 'company-a' AND user_id = 'user-a'"
)
connection.execute("INSERT INTO company_settings (company_id) VALUES ('company-a')")
connection.execute("INSERT INTO company_settings (company_id) VALUES ('company-b')")
connection.execute(
    """INSERT INTO invitations
       (id, company_id, email, role, token_hash, invited_by, expires_at)
       VALUES ('invite-a', 'company-a', 'new@example.test', 'manager',
               'invite-hash', 'user-a', unixepoch() + 3600)"""
)
connection.execute(
    """INSERT INTO email_verification_tokens
       (token_hash, user_id, expires_at, invitation_id)
       VALUES ('verify-hash', 'user-a', unixepoch() + 1800, 'invite-a')"""
)
bound_invitation = connection.execute(
    "SELECT invitation_id FROM email_verification_tokens WHERE token_hash = 'verify-hash'"
).fetchone()
if bound_invitation != ('invite-a',):
    raise SystemExit("Verification token was not bound to the exact invitation")
connection.execute("DELETE FROM invitations WHERE id = 'invite-a'")
if connection.execute(
    "SELECT 1 FROM email_verification_tokens WHERE token_hash = 'verify-hash'"
).fetchone():
    raise SystemExit("Deleting an invitation did not clean up its verification token")
connection.execute(
    """INSERT INTO customers (id, company_id, name, phone, city, created_by)
       VALUES ('customer-a', 'company-a', 'Client Before', '+79990000001', 'СПб', 'user-a')"""
)
connection.execute(
    "INSERT INTO customers (id, company_id, created_by) VALUES ('customer-b', 'company-b', 'user-b')"
)

try:
    connection.execute(
        """INSERT INTO calculations
           (id, company_id, created_by, customer_id, cleaning_type, area,
            base_amount, extras_amount, adjustment_amount, total_amount)
           VALUES ('bad-cross-tenant', 'company-a', 'user-a', 'customer-b',
                   'regular', 50, 4500, 0, 0, 4500)"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Cross-company customer reference was incorrectly accepted")

connection.execute(
    """INSERT INTO calculations
       (id, company_id, created_by, customer_id, cleaning_type, area,
        base_amount, extras_amount, adjustment_amount, total_amount,
        client_name_snapshot, client_phone_snapshot, client_city_snapshot)
       VALUES ('good-calculation', 'company-a', 'user-a', 'customer-a',
               'regular', 50, 4500, 0, 0, 4500,
               'Client Before', '+79990000001', 'СПб')"""
)

# A later edit to the customer card must not rewrite historical calculation contacts.
connection.execute(
    """UPDATE customers SET name = 'Client After', phone = '+79990000002', city = 'Пушкин'
       WHERE id = 'customer-a' AND company_id = 'company-a'"""
)
snapshot = connection.execute(
    """SELECT client_name_snapshot, client_phone_snapshot, client_city_snapshot
       FROM calculations WHERE id = 'good-calculation'"""
).fetchone()
if snapshot != ('Client Before', '+79990000001', 'СПб'):
    raise SystemExit(f"Customer edits changed a historical calculation snapshot: {snapshot}")

try:
    connection.execute(
        "UPDATE calculations SET client_name_snapshot = 'Tampered' WHERE id = 'good-calculation'"
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Calculation contact snapshot was mutable after creation")


violations = list(connection.execute("PRAGMA foreign_key_check"))
if violations:
    raise SystemExit(f"Foreign key violations: {violations}")

# Public quote links are company-owned, tied to a calculation and a company member.
connection.execute(
    """INSERT INTO public_quote_links
       (id, company_id, calculation_id, token_hash, expires_at, created_by)
       VALUES ('quote-link-a', 'company-a', 'good-calculation', 'token-hash-a',
               unixepoch() + 86400, 'user-a')"""
)
try:
    connection.execute(
        """INSERT INTO public_quote_links
           (id, company_id, calculation_id, token_hash, expires_at, created_by)
           VALUES ('bad-quote-link', 'company-a', 'good-calculation', 'token-hash-b',
                   unixepoch() + 86400, 'user-b')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("A quote link was incorrectly allowed for a non-member creator")

# Quote share/revoke mutations must re-check the live manager role inside SQL.
connection.execute(
    "INSERT INTO users (id, email, password_hash) VALUES ('quote-manager', 'quote-manager@example.test', 'hash-manager')"
)
connection.execute(
    "INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES ('company-a', 'quote-manager', 'manager', 1)"
)
share_sql = """INSERT INTO public_quote_links (id, company_id, calculation_id, token_hash, expires_at, created_by)
 SELECT ?, c.company_id, c.id, ?, ?, ?
   FROM calculations c
   JOIN company_memberships m ON m.company_id = c.company_id
  WHERE c.id = ? AND c.company_id = ? AND m.user_id = ? AND m.is_active = 1
    AND m.role IN ('owner', 'administrator', 'manager')"""
connection.execute(share_sql, (
    'quote-manager-active', 'token-manager-active', 2147483647,
    'quote-manager', 'good-calculation', 'company-a', 'quote-manager'
))
if connection.execute(
    "SELECT created_by FROM public_quote_links WHERE id = 'quote-manager-active'"
).fetchone() != ('quote-manager',):
    raise SystemExit("Active manager could not create a public quote link")

# Simulate role removal after the endpoint's initial authorization read.
connection.execute(
    "UPDATE company_memberships SET is_active = 0 WHERE company_id = 'company-a' AND user_id = 'quote-manager'"
)
connection.execute(share_sql, (
    'quote-manager-race-blocked', 'token-manager-blocked', 2147483647,
    'quote-manager', 'good-calculation', 'company-a', 'quote-manager'
))
if connection.execute(
    "SELECT COUNT(*) FROM public_quote_links WHERE id = 'quote-manager-race-blocked'"
).fetchone() != (0,):
    raise SystemExit("A deactivated manager created a quote link through stale authorization")

revoke_sql = """UPDATE public_quote_links SET revoked_at = unixepoch()
 WHERE id = ? AND company_id = ? AND revoked_at IS NULL
   AND EXISTS (
     SELECT 1 FROM company_memberships m
      WHERE m.company_id = public_quote_links.company_id
        AND m.user_id = ? AND m.is_active = 1
        AND m.role IN ('owner', 'administrator', 'manager')
   )"""
connection.execute(revoke_sql, ('quote-link-a', 'company-a', 'quote-manager'))
if connection.execute(
    "SELECT revoked_at FROM public_quote_links WHERE id = 'quote-link-a'"
).fetchone() != (None,):
    raise SystemExit("A deactivated manager revoked a quote link through stale authorization")

connection.execute(
    "UPDATE company_memberships SET is_active = 1 WHERE company_id = 'company-a' AND user_id = 'quote-manager'"
)
connection.execute(revoke_sql, ('quote-link-a', 'company-a', 'quote-manager'))
if connection.execute(
    "SELECT revoked_at IS NOT NULL FROM public_quote_links WHERE id = 'quote-link-a'"
).fetchone() != (1,):
    raise SystemExit("An active manager could not revoke a public quote link")

# Remove the isolated fixture so later order/tenant tests retain their original assumptions.
connection.execute("DELETE FROM public_quote_links WHERE created_by = 'quote-manager'")
connection.execute("DELETE FROM company_memberships WHERE company_id = 'company-a' AND user_id = 'quote-manager'")
connection.execute("DELETE FROM users WHERE id = 'quote-manager'")

# Order references must remain tenant-bound, including executor assignment and event history.
connection.execute(
    """INSERT INTO orders
       (id, company_id, created_by, status, price_amount)
       VALUES ('order-a', 'company-a', 'user-a', 'new', 1000)"""
)
try:
    connection.execute(
        """INSERT INTO orders
           (id, company_id, created_by, assigned_to, status)
           VALUES ('bad-assignee', 'company-a', 'user-a', 'user-b', 'assigned')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Cross-company executor assignment was incorrectly accepted")

try:
    connection.execute(
        """INSERT INTO order_events
           (id, company_id, order_id, actor_id, event_type)
           VALUES ('bad-event-actor', 'company-a', 'order-a', 'user-b', 'updated')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Cross-company order event actor was incorrectly accepted")

connection.execute(
    """INSERT INTO order_events
       (id, company_id, order_id, actor_id, event_type, new_value)
       VALUES ('event-a', 'company-a', 'order-a', 'user-a', 'created', 'new')"""
)
connection.execute(
    """INSERT INTO order_payments
       (id, company_id, order_id, received_by, amount, payment_method)
       VALUES ('payment-a', 'company-a', 'order-a', 'user-a', 500, 'cash')"""
)
connection.execute(
    """INSERT INTO order_payment_reversals
       (id, company_id, payment_id, reversed_by, reason)
       VALUES ('reversal-a', 'company-a', 'payment-a', 'user-a', 'Duplicate test payment')"""
)
try:
    connection.execute(
        """INSERT INTO order_payment_reversals
           (id, company_id, payment_id, reversed_by, reason)
           VALUES ('bad-reversal', 'company-b', 'payment-a', 'user-b', 'Cross-company reversal')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Cross-company payment reversal was incorrectly accepted")

try:
    connection.execute(
        """INSERT INTO order_payment_reversals
           (id, company_id, payment_id, reversed_by, reason)
           VALUES ('duplicate-reversal', 'company-a', 'payment-a', 'user-a', 'Second reversal')"""
    )
except sqlite3.IntegrityError:
    pass

else:
    raise SystemExit("Duplicate payment reversal was incorrectly accepted")

# Reversal retry keys are unique within a company, independently of payment uniqueness.
connection.execute(
    """INSERT INTO order_payments
       (id, company_id, order_id, received_by, amount, payment_method)
       VALUES ('payment-b', 'company-a', 'order-a', 'user-a', 250, 'cash')"""
)
connection.execute(
    """INSERT INTO order_payment_reversals
       (id, company_id, payment_id, reversed_by, reason, idempotency_key)
       VALUES ('reversal-b', 'company-a', 'payment-b', 'user-a', 'Duplicate test payment',
               'reversal-key-company-a-0001')"""
)
connection.execute(
    """INSERT INTO order_payments
       (id, company_id, order_id, received_by, amount, payment_method)
       VALUES ('payment-c', 'company-a', 'order-a', 'user-a', 150, 'cash')"""
)
try:
    connection.execute(
        """INSERT INTO order_payment_reversals
           (id, company_id, payment_id, reversed_by, reason, idempotency_key)
           VALUES ('reversal-c', 'company-a', 'payment-c', 'user-a', 'Another duplicate',
                   'reversal-key-company-a-0001')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Duplicate company-scoped reversal idempotency key was incorrectly accepted")

# Legacy reversals with NULL keys remain valid; multiple NULLs must not collide.
connection.execute(
    """INSERT INTO order_payment_reversals
       (id, company_id, payment_id, reversed_by, reason)
       VALUES ('reversal-c-legacy', 'company-a', 'payment-c', 'user-a', 'Legacy reversal without key')"""
)


try:
    connection.execute(
        """INSERT INTO order_payments
           (id, company_id, order_id, received_by, amount, payment_method)
           VALUES ('bad-payment-actor', 'company-a', 'order-a', 'user-b', 100, 'cash')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Cross-company payment recipient was incorrectly accepted")

try:
    connection.execute(
        """INSERT INTO order_payments
           (id, company_id, order_id, received_by, amount, payment_method)
           VALUES ('bad-payment', 'company-b', 'order-a', 'user-b', 500, 'cash')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Cross-company payment reference was incorrectly accepted")

try:
    connection.execute(
        """INSERT INTO order_payments
           (id, company_id, order_id, received_by, amount, payment_method)
           VALUES ('bad-amount', 'company-a', 'order-a', 'user-a', 0, 'cash')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Zero-value payment was incorrectly accepted")

try:
    connection.execute(
        """INSERT INTO order_events
           (id, company_id, order_id, actor_id, event_type)
           VALUES ('bad-event', 'company-b', 'order-a', 'user-b', 'created')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Cross-company order event reference was incorrectly accepted")

try:
    connection.execute(
        """INSERT INTO orders
           (id, company_id, created_by, calculation_id, status)
           VALUES ('bad-order', 'company-b', 'user-b', 'good-calculation', 'new')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Cross-company calculation reference in order was incorrectly accepted")

# Payment and reversal history must be append-only, and an order with any payment
# history must not be physically deleted (including by a future cascading delete).
for sql, description in [
    ("UPDATE order_payments SET amount = 600 WHERE id = 'payment-a'", "payment update"),
    ("DELETE FROM order_payments WHERE id = 'payment-a'", "payment delete"),
    ("UPDATE order_payment_reversals SET reason = 'Edited reason' WHERE id = 'reversal-a'", "reversal update"),
    ("DELETE FROM order_payment_reversals WHERE id = 'reversal-a'", "reversal delete"),
    ("DELETE FROM orders WHERE id = 'order-a'", "order delete with payment history"),
]:
    try:
        connection.execute(sql)
    except sqlite3.IntegrityError:
        pass
    else:
        raise SystemExit(f"Immutable ledger protection failed: {description} was allowed")

required_triggers = {
    "prevent_order_payment_update",
    "prevent_order_payment_delete",
    "prevent_order_payment_reversal_update",
    "prevent_order_payment_reversal_delete",
    "prevent_order_delete_with_payments",
    "prevent_calculation_contact_snapshot_update",
}
actual_triggers = {
    row[0]
    for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'")
}
missing_triggers = required_triggers - actual_triggers
if missing_triggers:
    raise SystemExit(f"Missing immutable ledger triggers: {sorted(missing_triggers)}")

violations = list(connection.execute("PRAGMA foreign_key_check"))
if violations:
    raise SystemExit(f"Foreign key violations: {violations}")

rate_limit_indexes = {
    row[1] for row in connection.execute("PRAGMA index_list('auth_rate_limits')").fetchall()
}
if "idx_auth_rate_limits_window_started" not in rate_limit_indexes:
    raise SystemExit("Missing auth rate-limit cleanup index")

# Execute the exact quote-share and quote-revoke SQL predicates against SQLite.
# This verifies SQL syntax and that a manager role revoked before mutation is rejected.
share_sql = """
INSERT INTO public_quote_links (id, company_id, calculation_id, token_hash, expires_at, created_by)
SELECT ?, c.company_id, c.id, ?, ?, ?
  FROM calculations c
  JOIN company_memberships m ON m.company_id = c.company_id
 WHERE c.id = ? AND c.company_id = ? AND m.user_id = ? AND m.is_active = 1
   AND m.role IN ('owner', 'administrator', 'manager')
"""
share_values = (
    "quote-link-sql-test", "token-hash-sql-test", int(connection.execute("SELECT unixepoch()").fetchone()[0]) + 86400,
    "user-a", "good-calculation", "company-a", "user-a",
)
share_cursor = connection.execute(share_sql, share_values)
if share_cursor.rowcount != 1:
    raise SystemExit("Authorized manager could not create a public quote link")

connection.execute(
    "UPDATE company_memberships SET role = 'executor' WHERE company_id = 'company-a' AND user_id = 'user-a'"
)
denied_share = connection.execute(
    share_sql,
    ("quote-link-denied", "token-hash-denied", int(connection.execute("SELECT unixepoch()").fetchone()[0]) + 86400,
     "user-a", "good-calculation", "company-a", "user-a"),
)
if denied_share.rowcount != 0:
    raise SystemExit("Quote creation SQL accepted a member after manager role was revoked")

revoke_sql = """
UPDATE public_quote_links SET revoked_at = unixepoch()
 WHERE id = ? AND company_id = ? AND revoked_at IS NULL
   AND EXISTS (
     SELECT 1 FROM company_memberships m
      WHERE m.company_id = public_quote_links.company_id
        AND m.user_id = ? AND m.is_active = 1
        AND m.role IN ('owner', 'administrator', 'manager')
   )
"""
denied_revoke = connection.execute(revoke_sql, ("quote-link-sql-test", "company-a", "user-a"))
if denied_revoke.rowcount != 0:
    raise SystemExit("Quote revocation SQL accepted a member after manager role was revoked")

connection.execute(
    "UPDATE company_memberships SET role = 'manager' WHERE company_id = 'company-a' AND user_id = 'user-a'"
)
allowed_revoke = connection.execute(revoke_sql, ("quote-link-sql-test", "company-a", "user-a"))
if allowed_revoke.rowcount != 1:
    raise SystemExit("Authorized manager could not revoke a public quote link")


# Exercise public quote retrieval against the migrated SQLite schema.
# Only active, unexpired, non-revoked token hashes may resolve to a quote.
now = int(connection.execute("SELECT unixepoch()").fetchone()[0])
connection.execute(
    """INSERT INTO public_quote_links
       (id, company_id, calculation_id, token_hash, expires_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?)""",
    ("quote-live-test", "company-a", "good-calculation", "quote-live-token-hash", now + 86400, "user-a"),
)
connection.execute(
    """INSERT INTO public_quote_links
       (id, company_id, calculation_id, token_hash, expires_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?)""",
    ("quote-expired-test", "company-a", "good-calculation", "quote-expired-token-hash", now - 1, "user-a"),
)
connection.execute(
    """INSERT INTO public_quote_links
       (id, company_id, calculation_id, token_hash, expires_at, revoked_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)""",
    ("quote-revoked-test", "company-a", "good-calculation", "quote-revoked-token-hash", now + 86400, now, "user-a"),
)
public_quote_sql = """
SELECT c.id, c.cleaning_type AS cleaningType, c.area, c.rooms, c.bathrooms,
       c.windows_count AS windowsCount, c.base_amount AS baseAmount,
       c.extras_amount AS extrasAmount, c.adjustment_amount AS adjustmentAmount,
       c.total_amount AS totalAmount, c.details_json AS details,
       c.created_at AS createdAt, c.client_name_snapshot AS clientName,
       c.client_city_snapshot AS clientCity,
       co.name AS companyName, co.city AS companyCity, co.phone AS companyPhone,
       q.expires_at AS expiresAt
  FROM public_quote_links q
  JOIN calculations c ON c.id = q.calculation_id AND c.company_id = q.company_id
  JOIN companies co ON co.id = q.company_id
 WHERE q.token_hash = ? AND q.revoked_at IS NULL AND q.expires_at > unixepoch()
 LIMIT 1
"""
live_quote = connection.execute(public_quote_sql, ("quote-live-token-hash",)).fetchone()
if live_quote is None:
    raise SystemExit("A valid active public quote token did not resolve")
if connection.execute(public_quote_sql, ("quote-expired-token-hash",)).fetchone() is not None:
    raise SystemExit("An expired public quote token resolved")
if connection.execute(public_quote_sql, ("quote-revoked-token-hash",)).fetchone() is not None:
    raise SystemExit("A revoked public quote token resolved")
if "clientPhone" in [column[0] for column in connection.execute(public_quote_sql, ("quote-live-token-hash",)).description]:
    raise SystemExit("Public quote SQL exposes the customer's phone number")
connection.execute("DELETE FROM public_quote_links WHERE id IN (?, ?, ?)",
                   ("quote-live-test", "quote-expired-test", "quote-revoked-test"))

# Exercise the exact invited-user email-verification SQL sequence against SQLite.
connection.execute(
    "INSERT INTO users (id, email, password_hash, full_name) VALUES ('invite-user', 'invitee@example.test', 'test-hash', 'Invitee')"
)
connection.execute(
    """INSERT INTO invitations
       (id, company_id, email, role, token_hash, invited_by, expires_at)
       VALUES ('invite-flow', 'company-b', 'invitee@example.test', 'executor',
               'invite-flow-token-hash', 'user-b', unixepoch() + 1800)"""
)
connection.execute(
    """INSERT INTO company_memberships (company_id, user_id, role, is_active)
       VALUES ('company-b', 'invite-user', 'executor', 0)"""
)
connection.execute(
    """INSERT INTO email_verification_tokens (token_hash, user_id, expires_at, invitation_id)
       VALUES ('invite-flow-verification-hash', 'invite-user', unixepoch() + 1800, 'invite-flow')"""
)
verify_user = connection.execute(
    """UPDATE users
          SET email_verified_at = unixepoch(), updated_at = unixepoch()
        WHERE id = ? AND email_verified_at IS NULL
          AND (
            ? IS NULL OR EXISTS (
              SELECT 1
                FROM invitations i
                JOIN company_memberships m
                  ON m.company_id = i.company_id AND m.user_id = users.id
               WHERE i.id = ? AND i.accepted_at IS NULL
                 AND i.expires_at > unixepoch() AND m.is_active = 0
            )
          )""",
    ("invite-user", "invite-flow", "invite-flow"),
)
if verify_user.rowcount != 1:
    raise SystemExit("Valid invitation email verification did not activate the user account")
activate_membership = connection.execute(
    """UPDATE company_memberships
          SET is_active = 1
        WHERE user_id = ? AND is_active = 0
          AND company_id = (
            SELECT company_id FROM invitations
             WHERE id = ? AND accepted_at IS NULL AND expires_at > unixepoch()
          )
          AND EXISTS (
            SELECT 1 FROM users
             WHERE id = ? AND email_verified_at IS NOT NULL
          )""",
    ("invite-user", "invite-flow", "invite-user"),
)
if activate_membership.rowcount != 1:
    raise SystemExit("Email verification did not activate the invited company membership")
accept_invitation = connection.execute(
    """UPDATE invitations
          SET accepted_at = unixepoch()
        WHERE id = ? AND accepted_at IS NULL AND expires_at > unixepoch()
          AND EXISTS (
            SELECT 1 FROM company_memberships
             WHERE user_id = ? AND company_id = invitations.company_id AND is_active = 1
          )""",
    ("invite-flow", "invite-user"),
)
if accept_invitation.rowcount != 1:
    raise SystemExit("Verified invited membership did not consume its invitation")
consume_verification = connection.execute(
    """UPDATE email_verification_tokens SET used_at = unixepoch()
        WHERE token_hash = ? AND used_at IS NULL
          AND EXISTS (
            SELECT 1 FROM invitations
             WHERE id = ? AND accepted_at IS NOT NULL
          )""",
    ("invite-flow-verification-hash", "invite-flow"),
)
if consume_verification.rowcount != 1:
    raise SystemExit("Successful invitation verification did not consume its token")
connection.execute(
    "UPDATE email_verification_tokens SET used_at = unixepoch() WHERE user_id = ? AND used_at IS NULL",
    ("invite-user",),
)
invite_state = connection.execute(
    """SELECT u.email_verified_at IS NOT NULL, m.is_active, i.accepted_at IS NOT NULL,
              t.used_at IS NOT NULL
         FROM users u
         JOIN company_memberships m ON m.user_id = u.id AND m.company_id = 'company-b'
         JOIN invitations i ON i.id = 'invite-flow'
         JOIN email_verification_tokens t ON t.user_id = u.id AND t.invitation_id = i.id
        WHERE u.id = 'invite-user'"""
).fetchone()
if invite_state != (1, 1, 1, 1):
    raise SystemExit(f"Invitation verification did not reach the expected final state: {invite_state}")

# Exercise the exact password-reset transaction SQL against SQLite.
connection.execute(
    "INSERT INTO users (id, email, password_hash, full_name, email_verified_at) VALUES ('reset-user', 'reset@example.test', 'old-hash', 'Reset User', unixepoch())"
)
connection.execute(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('reset-session-1', 'reset-user', unixepoch() + 86400)"
)
connection.execute(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('reset-session-2', 'reset-user', unixepoch() + 86400)"
)
connection.execute(
    "INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES ('reset-token-active', 'reset-user', unixepoch() + 1800)"
)
connection.execute(
    "INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES ('reset-token-other', 'reset-user', unixepoch() + 1800)"
)
new_hash = "new-password-hash"
reset_statements = [
    (
        """UPDATE users SET password_hash = ?, updated_at = unixepoch()
            WHERE id = (
              SELECT user_id FROM password_reset_tokens
               WHERE token_hash = ? AND used_at IS NULL AND expires_at > unixepoch()
               LIMIT 1
            )""",
        (new_hash, "reset-token-active"),
    ),
    (
        """UPDATE password_reset_tokens SET used_at = unixepoch()
            WHERE token_hash = ? AND used_at IS NULL AND expires_at > unixepoch()
              AND EXISTS (
                SELECT 1 FROM users
                 WHERE users.id = password_reset_tokens.user_id
                   AND users.password_hash = ?
              )""",
        ("reset-token-active", new_hash),
    ),
    (
        """UPDATE sessions SET revoked_at = unixepoch()
            WHERE user_id = (
              SELECT user_id FROM password_reset_tokens
               WHERE token_hash = ? AND used_at IS NOT NULL
                 AND expires_at > unixepoch()
               LIMIT 1
            ) AND revoked_at IS NULL
              AND EXISTS (
                SELECT 1 FROM users
                 WHERE users.id = sessions.user_id
                   AND users.password_hash = ?
              )""",
        ("reset-token-active", new_hash),
    ),
    (
        """UPDATE password_reset_tokens SET used_at = unixepoch()
            WHERE user_id = (
              SELECT user_id FROM password_reset_tokens
               WHERE token_hash = ? AND used_at IS NOT NULL
                 AND expires_at > unixepoch()
               LIMIT 1
            ) AND used_at IS NULL
              AND EXISTS (
                SELECT 1 FROM users
                 WHERE users.id = password_reset_tokens.user_id
                   AND users.password_hash = ?
              )""",
        ("reset-token-active", new_hash),
    ),
]
for statement, values in reset_statements:
    connection.execute(statement, values)
reset_state = connection.execute(
    """SELECT u.password_hash,
              (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NOT NULL),
              (SELECT COUNT(*) FROM password_reset_tokens t WHERE t.user_id = u.id AND t.used_at IS NOT NULL)
         FROM users u WHERE u.id = 'reset-user'"""
).fetchone()
if reset_state != (new_hash, 2, 2):
    raise SystemExit(f"Password reset did not change password, revoke sessions and consume tokens: {reset_state}")

# An expired token must not update a password, revoke sessions or consume unrelated tokens.
connection.execute(
    "INSERT INTO users (id, email, password_hash, full_name, email_verified_at) VALUES ('expired-reset-user', 'expired-reset@example.test', 'expired-old-hash', 'Expired Reset', unixepoch())"
)
connection.execute(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('expired-reset-session', 'expired-reset-user', unixepoch() + 86400)"
)
connection.execute(
    "INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES ('expired-reset-token', 'expired-reset-user', unixepoch() - 1)"
)
expired_hash = "must-not-be-applied"
for index, (statement, _values) in enumerate(reset_statements):
    expired_values = (expired_hash, "expired-reset-token") if index == 0 else ("expired-reset-token", expired_hash)
    connection.execute(statement, expired_values)
expired_state = connection.execute(
    """SELECT u.password_hash,
              (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NOT NULL),
              (SELECT used_at FROM password_reset_tokens t WHERE t.user_id = u.id)
         FROM users u WHERE u.id = 'expired-reset-user'"""
).fetchone()
if expired_state != ("expired-old-hash", 0, None):
    raise SystemExit(f"Expired reset token changed account state: {expired_state}")

# A consumed token must not permit another password change or session revocation.
replay = connection.execute(
    reset_statements[0][0],
    ("replayed-password-hash", "reset-token-active"),
)
if replay.rowcount != 0:
    raise SystemExit("A consumed password-reset token was accepted on replay")


# SaaS subscription schema: plans are server-owned, company-scoped and unpriced
# until commercial terms and a payment provider are approved.
connection.execute(
    "INSERT INTO subscription_plans (id, code, display_name) VALUES ('plan-draft', 'draft', 'Draft plan')"
)
if connection.execute(
    "SELECT price_monthly_rub, price_yearly_rub, is_active FROM subscription_plans WHERE id = 'plan-draft'"
).fetchone() != (None, None, 0):
    raise SystemExit("Draft SaaS plans must remain unpriced and inactive by default")

connection.execute(
    "INSERT INTO company_subscriptions (id, company_id, plan_id, status) VALUES ('subscription-a', 'company-a', 'plan-draft', 'trialing')"
)
try:
    connection.execute(
        "INSERT INTO company_subscriptions (id, company_id, plan_id, status) VALUES ('subscription-a-duplicate', 'company-a', 'plan-draft', 'active')"
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("A company was incorrectly allowed to have multiple current subscriptions")

try:
    connection.execute(
        "INSERT INTO company_subscriptions (id, company_id, plan_id, status) VALUES ('subscription-invalid', 'company-b', 'plan-draft', 'unknown')"
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("An unsupported SaaS subscription status was accepted")

try:
    connection.execute(
        "INSERT INTO company_subscriptions (id, company_id, plan_id, status) VALUES ('subscription-cross-plan', 'company-b', 'missing-plan', 'trialing')"
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("A subscription referencing a nonexistent platform plan was accepted")

connection.execute(
    """INSERT INTO subscription_events
       (id, provider, provider_event_id, company_id, event_type, payload_hash)
       VALUES ('event-sub-a', 'test-provider', 'evt-unique-1', 'company-a', 'subscription.created', 'hash-a')"""
)
try:
    connection.execute(
        """INSERT INTO subscription_events
           (id, provider, provider_event_id, company_id, event_type, payload_hash)
           VALUES ('event-sub-duplicate', 'test-provider', 'evt-unique-1', 'company-b', 'subscription.created', 'hash-b')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("Duplicate provider webhook event was incorrectly accepted")

try:
    connection.execute(
        """INSERT INTO subscription_events
           (id, provider, provider_event_id, company_id, event_type, payload_hash)
           VALUES ('event-sub-cross-tenant', 'test-provider', 'evt-unique-2', 'missing-company', 'subscription.created', 'hash-c')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise SystemExit("A subscription event was allowed to reference a nonexistent tenant")

if connection.execute(
    "SELECT COUNT(*) FROM subscription_events WHERE provider_event_id = 'evt-unique-1'"
).fetchone() != (1,):
    raise SystemExit("Subscription webhook idempotency constraint failed")

print(f"Schema OK: {len(MIGRATIONS)} migrations applied; tenant isolation, invitation binding, immutable payment ledger, calculation contact snapshots, order integrity and rate-limit cleanup index passed.")

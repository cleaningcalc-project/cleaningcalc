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
}
missing = required - tables
if missing:
    raise SystemExit(f"Missing tables: {sorted(missing)}")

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
       (id, company_id, created_by, cleaning_type, area,
        base_amount, extras_amount, adjustment_amount, total_amount)
       VALUES ('good-calculation', 'company-a', 'user-a',
               'regular', 50, 4500, 0, 0, 4500)"""
)

violations = list(connection.execute("PRAGMA foreign_key_check"))
if violations:
    raise SystemExit(f"Foreign key violations: {violations}")

# Order references must remain tenant-bound, including executor assignment and event history.
connection.execute(
    """INSERT INTO orders
       (id, company_id, created_by, status, price_amount)
       VALUES ('order-a', 'company-a', 'user-a', 'new', 1000)"""
)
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

violations = list(connection.execute("PRAGMA foreign_key_check"))
if violations:
    raise SystemExit(f"Foreign key violations: {violations}")

print(f"Schema OK: {len(MIGRATIONS)} migrations applied; tenant isolation, invitation binding and order, payment and reversal integrity passed.")

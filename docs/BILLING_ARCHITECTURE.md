# SaaS Subscription and Billing Architecture — КлинингКальк 2.0

**Status:** SaaS subscription schema, server-side order/seat entitlements, read-only subscription and active-plan APIs, and an owner-facing billing overview/catalog are implemented on the integration branch. The plan catalog remains empty by default; no prices are approved, automatic trials are disabled by default, and only an isolated Node test checkout is implemented. No live merchant, recurring charges or paid access activation are enabled.

## Product segments and tariff hypothesis

The product is intended to serve two core customer segments:

1. **Small cleaning companies:** need a reliable calculator, customer list, saved calculations and a simple workflow.
2. **Medium cleaning companies:** need multiple employee accounts, roles, orders, scheduling, financial control and operational oversight.

A preliminary three-tier hypothesis from earlier product planning is:

| Plan | Preliminary price | Intended scope | Status |
|---|---:|---|---|
| Start | 990 ₽ / month | Calculator, customers/history, one owner account | Unapproved hypothesis |
| Pro | 2,490 ₽ / month | Start plus employee accounts, orders/tasks, roles and settings | Unapproved hypothesis |
| Business | 4,990 ₽ / month | Pro plus advanced analytics, branches/automation and priority support | Unapproved hypothesis |

These prices and included features are not approved and must not be shown to customers or used for billing. The preferred commercial model is a base subscription per company plus explicit limits for seats and selected features. Exact seat limits, order limits, trial duration, overage pricing, annual discounts and grace period remain undecided.

Do not advertise features that are not implemented. In particular, branch management, advanced analytics and automated workflows require separate product verification before being included in a paid plan.

## Important distinction: operational payments vs SaaS billing

The current payments API and ledger record money a cleaning company receives from its own customers for cleaning orders. They are not subscription payments to КлинингКальк. SaaS subscriptions use separate tables and must remain a separate ledger. The repository has no live checkout, recurring-payment integration or live provider webhook yet; these remain commercial release gaps.

## Proposed data model

### subscription_plans

- id
- code (start, pro, business)
- display_name
- price_monthly_rub (nullable until approved)
- price_yearly_rub (nullable until approved)
- currency (RUB)
- billing_interval
- max_active_seats
- max_orders_per_period
- features_json
- is_active
- created_at / updated_at

Plan definitions must be server-owned. A browser request must never be able to grant itself a plan or increase its limits.

### company_subscriptions

- id
- company_id (one current subscription per company)
- plan_id
- status: trialing, active, past_due, canceled, expired
- trial_started_at / trial_ends_at
- current_period_started_at / current_period_ends_at
- cancel_at_period_end
- provider
- provider_customer_id
- provider_subscription_id
- created_at / updated_at

### subscription_events

- id
- provider
- provider_event_id (unique per provider for idempotency)
- company_id
- event_type
- payload_hash
- processing_status
- received_at / processed_at

Do not store payment-card numbers, CVV values or raw provider secrets. Verify webhook signatures, validate event ownership and process events idempotently.

## Entitlement enforcement

Subscription rules must be enforced on the server, not only by hiding buttons in the UI.

- Seat limits: enforce when creating/reactivating invitations and memberships.
- Order limits: enforce when creating orders, using the company's subscription period.
- Feature flags: enforce on the corresponding API endpoints.
- Expired subscription: move the workspace to a clearly defined read-only or restricted state; never delete company data automatically.
- Past-due subscription: apply an explicitly approved grace period before restricting writes.
- Plan changes: define whether limits apply immediately or at the next billing period.
- Owner/admin: can view subscription status and billing history; managers/executors cannot change billing.

The entitlement service should accept a company ID only after the existing session and active membership checks have established that the user belongs to that company.

## Webhook verification building block

The integration branch includes `functions/api/_lib/billing-webhook.js`, a fail-closed timestamped HMAC-SHA256 verifier. It verifies signatures against the untouched raw request body, enforces a bounded timestamp tolerance, supports multiple `v1` signatures, and compares digests without an early-exit byte comparison. Unit tests cover valid signatures, body tampering, wrong/short secrets, malformed headers, stale/future timestamps and signature rotation.

This helper implements the canonical signing input `<timestamp>.<rawBody>` with a `t=...,v1=...` header. It is not a universal payment-provider protocol. A provider adapter must first confirm the provider's exact signing specification and only call this helper when the canonical payload and header format match. Provider-specific signature formats require a dedicated verifier; never weaken verification to accept unsigned JSON. The helper is not yet wired to a public webhook endpoint, and no provider has been selected.

## Verified subscription event processing

A provider-neutral internal processor is available at `functions/api/_lib/subscription-events.js`. It accepts only a normalized event after an adapter has verified the provider signature and payload. It resolves the company by the stored provider/subscription identifier (never by a company ID supplied in the event), records provider event IDs idempotently, applies only an allowlisted set of subscription transitions, rejects malformed billing periods, and ignores events older than the last provider event timestamp (stored separately from local updated_at so delayed delivery is handled correctly). Events sharing a timestamp are deterministically ordered by provider event ID; the processor marks a raced event ignored if a newer event wins the conditional update. The D1 batch keeps event insertion, subscription update and event finalization together.

Supported normalized event types are activation, renewal, payment failure, cancellation and expiry. Unknown event types are recorded as ignored. This is an internal building block, not a public webhook endpoint: no provider-specific adapter, endpoint, checkout or live payment is enabled. Provider adapters must map their documented event semantics to these normalized types and verify signatures before invoking the processor. The processor's ordering cursor is stored separately in `provider_event_at` and `last_provider_event_id`; local `updated_at` is not used to order provider events. Provider-specific event ordering and delayed-delivery behavior must still be validated against the selected provider before production use.

## Server-priced plan quote

The authenticated endpoint `POST /api/subscription/quote` returns an informational monthly or yearly quote for an active plan. The owner cabinet now exposes monthly/yearly quote actions for published prices and clearly labels the result as informational only. It checks owner/administrator membership, reads the price from the server-owned plan catalog, ignores any client-supplied amount, and refuses inactive plans, missing prices or non-RUB currency. It does not create a checkout session, lock a price, start a subscription or initiate a payment. The eventual provider checkout must independently re-read and validate the plan price immediately before creating a provider session.

## Payment-provider decision

No provider has been selected. Provider selection depends on the seller's legal status, merchant eligibility, recurring-payment terms, payout account, refund/dispute handling and supported Russian payment methods.

Do not integrate a provider or create a merchant account based only on technical convenience. Before implementation, establish whether the seller will operate as an individual entrepreneur, legal entity or self-employed person, then compare providers against that status and the required recurring-payment model. Provider credentials and webhook secrets must be configured outside Git and never pasted into chat.

## Implementation sequence

1. Approve customer-facing plan names, included features, seat/order limits, prices, trial length and grace period.
2. Confirm seller legal status and select an eligible Russian payment provider.
3. Add subscription schema and a server-side entitlement service with migration and tests.
4. Add provider checkout/session creation and signed, idempotent webhooks.
5. Add owner-facing plan, subscription status, invoices/payment history and cancellation controls.
6. Add live Preview tests for successful payment, duplicate webhook, failed payment, cancellation, renewal, expiry, seat limit and tenant isolation.
7. Only then enable subscription enforcement for real customer companies and prepare Production release.

## Current implementation state

- Migration `0014_saas_subscriptions.sql` adds the platform-owned plan catalog, one current subscription record per company and an idempotent provider-event ledger.
- Draft plans default to inactive with NULL prices. No customer-facing tariff is published and no company is automatically subscribed.
- Schema checks cover tenant foreign keys, one-current-subscription uniqueness, allowed states and provider event idempotency.
- Runtime server-side order entitlement enforcement is implemented: active/trialing subscriptions are checked before order creation, order quotas are counted on the server, and expired/ineligible subscriptions cannot create orders through direct API calls. Companies without a subscription remain temporarily grandfathered during rollout.
- Employee seat limits are enforced when invitations are created and accepted. Unexpired pending invitations reserve seats, and the invitation INSERT rechecks the cap atomically to prevent concurrent overbooking.
- A read-only subscription overview API is available to owners/administrators and reports plan, status and usage; executors are denied access.
- An authenticated plan catalog API exposes active plans only to owners/administrators. The owner cabinet displays subscription usage and the published catalog in read-only mode.
- Checkout, signed webhooks, invoices, cancellation controls and automated plan changes are not implemented.

## Current decision

Keep SaaS billing out of the Production release until the commercial terms and provider are selected. The existing operational order-payment ledger must remain separate from the SaaS subscription ledger. No subscription prices have been approved, no provider account has been connected, and no billing operation has been performed.


## Subscription event history

`GET /api/subscription/events` returns the latest 50 normalized subscription event types and processing states for the authenticated company owner or administrator. Provider customer/subscription identifiers and payload hashes are intentionally excluded. This is an audit view of webhook events, not an invoice or payment ledger.

## Optional trial for a newly registered owner

Apply migration `20261223_signup_trials.sql` before configuration. Select an approved active plan in the server catalog and set both `SIGNUP_TRIAL_PLAN` (its code) and `SIGNUP_TRIAL_DAYS` (an integer string from 1 through 365). No duration or price is seeded. An incomplete configuration blocks new company registration with HTTP 503. With both variables absent the existing unrestricted signup behavior remains. Verify these settings before opening registration commercially.

Registration reserves the plan ID and duration in the same transaction as the company. The first email verification starts the clock in UTC. Resending a link does not change the reservation. Existing subscriptions take precedence. Invitations create no trials. Deactivating a plan stops new work under that plan. At expiry new orders and seats are blocked while saved information remains readable. No checkout or charge is initiated.

To stop offering new trials remove both variables together only in an environment where unrestricted signup is intended. Keep the migration in place for pending verifications. Exercise registration, resend, repeated verification, staff enrollment and expiration with `node --test tests/signup-trials.test.js`.

## Isolated YooKassa checkout rehearsal

Only the Node test runtime supports this checkout. Use a disposable SQLite database with migrations through `20261224_test_checkout.sql`, an active priced test plan and one synthetic owner. Configure `NODE_ENV=test`, identical canonical HTTPS `PUBLIC_ORIGIN` and `APP_ORIGIN`, and `TEST_CHECKOUT_COMPANY` for that company. Supply `YOOKASSA_TEST_SHOP` and `YOOKASSA_TEST_SECRET` from the test merchant through the deployment secret store. Never supply production keys. The Node adapter supplies its own runtime marker. Cloudflare Preview does not need the sandbox table.

In the test shop subscribe to payment.succeeded and payment.canceled at /api/subscription/test-notification. The server verifies the shop test flag before creation and retrieves the payment independently of notifications and browser redirects. Test receipts stay in test_checkouts. They do not update entitlements or the cleaning company's payment ledger. No recurring payment method is saved.

Use the owner cabinet to request a monthly or annual quote, create a test payment and follow the test link. After returning, check the status in the cabinet. A creation timeout can be retried using the original attempt for one hour. Reconcile pending payments before switching test companies or owners. Remove the test configuration to disable this flow.

Local tests use a simulated provider. A test merchant rehearsal is still required. Live acquiring, fiscal receipts, refunds and activation of paid subscriptions are outside this sandbox.

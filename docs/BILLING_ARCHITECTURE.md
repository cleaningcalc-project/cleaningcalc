# SaaS Subscription and Billing Architecture — КлинингКальк 2.0

**Status:** schema foundation added in migration `0014_saas_subscriptions.sql`. The plan catalog is empty; no prices are approved, no subscription is assigned automatically, and no payment-provider credentials, checkout flow, webhook handler or recurring charges have been implemented.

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

The current payments API and ledger record money a cleaning company receives from its own customers for cleaning orders. They are not subscription payments to КлинингКальк.

The repository currently has no company subscription table, SaaS plan catalog, checkout flow, recurring-payment integration, provider webhook or subscription entitlement enforcement. This is a commercial release gap.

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
- Checkout, signed webhooks, invoices and automated plan changes are not implemented. The cabinet currently provides read-only subscription and plan information.

## Current decision

Keep SaaS billing out of the Production release until the commercial terms and provider are selected. The existing operational order-payment ledger must remain separate from the SaaS subscription ledger. No subscription prices have been approved, no provider account has been connected, and no billing operation has been performed.

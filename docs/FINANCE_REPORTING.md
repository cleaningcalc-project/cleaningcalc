# Financial report period semantics

The company finance dashboard is an operational ledger view. It is not a statutory accounting report and does not prove that cash was refunded to a customer.

## Monthly measures

- **Gross receipts**: sum of payment ledger entries whose `paid_at` timestamp falls inside the selected month.
- **Payment entry count**: number of payment ledger entries whose `paid_at` timestamp falls inside the selected month, including entries later annulled.
- **Annulments**: sum and count of payment entries whose immutable annulment record has `reversed_at` inside the selected month. A later annulment is reported in the month it occurred, not retroactively in the original receipt month.
- **Receipts after annulments**: gross receipts for the selected month minus annulments recorded in the selected month. This is a period-activity indicator; it can include annulments of payments received in earlier months and can therefore be negative.
- **Outstanding balances**: order balances calculated from payment entries that have no annulment record. These are current operational balances, not a month-end historical snapshot.

The legacy `summary.receivedAmount` field remains the sum of currently active (not annulled) payment entries by their original `paid_at` month for API compatibility. The dashboard uses the explicit gross, annulment, and period-adjusted fields instead. The employee report also reflects currently active payments by original receipt date, so a later annulment changes that employee's historical active-payment total. The order balances and order report are current operational balances at report time, not historical month-end snapshots.

## Annulment is not a refund

An annulment is an immutable correction that removes a payment entry from active order-balance calculations. It does not record a cash transfer back to the customer, a refund method, or a refund settlement date. Do not describe the annulment amount as confirmed cash refunds. A separate refund ledger/workflow is required if the product must track money actually returned.

## Time zone

Current month boundaries are calculated in UTC. Before commercial production, define the company reporting time zone (likely a company-level setting) and test month-boundary behavior for the target market. Do not silently reinterpret existing ledger timestamps.

## Data consistency

All report queries are executed in one D1 batch so the returned summary, payment list, outstanding balances, employee report, annulments, and order report use one consistent database batch.

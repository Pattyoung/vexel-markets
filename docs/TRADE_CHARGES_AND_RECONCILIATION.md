# Trade charges, rollover and reconciliation

The runtime remains demo-only. Migrations 009 and 010 extend the existing fill, market quote, FX, liability and approval records. Existing payments, executions and journals are preserved. All active trade terms and schedules must be independently approved.

## Configuration and ledger boundaries

Catalog proposes a version through the Finance Authority API, Finance reviews it, and Operations activates it. The chart scope identifies the proposed entity book and contains an approved functional currency and mappings for customer cash, customer trading liabilities, valuation, realized and dealing P&L, commission, spread, financing, swap, FX, payment clearing, deposit and withdrawal liabilities, rounding and adjustments. The commission, financing and rounding posting paths validate and pin the chart version. Account balance includes the charge liability legs. Original-currency and broker functional reporting legs are separate balanced pairs and should remain separately classified in financial statements.

Trading specifications explicitly opt in using governed fee and financing treatments and name the applicable rule scopes. Commission supports per lot, fixed per billed side, round turn collected on opening, and percentage of fill notional in its profit currency. The approved minimum is applied per billed fill. Account-currency conversion and margin checks include the opening fee. Each partial or full close is a separate fill and can be charged under the effective rule. The fill and all required charge legs commit together. No duplicate charge can be created for an execution.

## Rollover and rounding

Operations or an authorized scheduling job invokes POST /v1/admin/financing/policies/:id/rollover. Approval specifies a timezone, absolute instants with offsets, allowed processing windows, and one or three accrual units per window. Calendar approval determines which windows exist for weekends and holidays. The job reconstructs the position as of the approved cutoff, chooses long or short rates, and supports fixed per lot, points using pinned tick value, and percentage of entry notional. Account locking coordinates with fills and cash activity. One position and cutoff can produce one charge. Reinvocation after failure or restart picks up eligible work inside the approved processing window. Unavailable marks or FX inputs produce an exception in the run response. Deployment of an unattended job, expired-window exception handling and additional calculation bases remain operational work.

POST /v1/admin/rounding/policies/:id/realize aggregates charge-conversion residuals by chart and account currency. The approved policy realizes whole accounting units toward zero and carries the remaining exact fraction. Every source charge is consumed at most once. When the amount is nonzero, the batch records a balanced broker pair between rounding and FX clearing with the approved orientation. It does not adjust customer balances. Original FX settlement and correction residuals remain in their existing evidence records.

Virtual funding validates each approved currency's minor units up to the database envelope. Legacy USD with no registry version retains two decimals and its historical request canonicalization.

## Reconstruction and release dependencies

The reconciliation endpoint recomputes fill-side price, accumulated signed position quantity, dealing allocation, original-currency realized P&L, commission, and cutoff financing from orders, quote evidence, fills, approved rules and contract versions. It also checks charge FX observations, journal legs, rounding aggregation, and existing FX correction and cash control checks. Exceptions include affected identifiers. The service does not fix discrepancies automatically.

The existing pricing adapter remains the trade-price interface. The accounting rate provider contract supplies provenance to the existing entitlement-checked FX ingestion service. A licensed provider still requires a signed agreement, official documentation and controlled credentials.

Entity-wide posting and statutory consolidation, account-type fee routing, separate spread recognition, charge-specific reversals, independent reconstruction of unrealized valuations and consolidated trial balances, protection amendments and position increases require further implementation. The previous FX reversal and replacement workflow remains available. Production activation requires the existing independent Finance, legal, custody, security and operational approvals.

# Unresolved decisions

All entries are open. Owners below are accountable roles to assign. Record an approver, approved outcome and effective date when closing each decision.

| ID | Decision | Suggested owner | Needed before |
| --- | --- | --- | --- |
| B01 | Legal entity, target and excluded markets, customer eligibility, licensing and permitted products | Legal and Compliance | External pilot or live launch, as applicable |
| B02 | Demo instruments, account and settlement currencies, contract sizes, tick and lot increments, and trading calendars | Product and Dealing | Demo pricing and orders |
| B03 | Market-data vendor, permitted display and replay rights, fallback feed and freshness rules | Dealing and Legal | Feed integration |
| B04 | Spread method, values, configuration scope, approvals and activation history | Dealing and Risk | Executable quotes |
| B05 | Supported order types, time-in-force, fill granularity, quote tolerance, repricing, requotes and rejection rules | Product and Dealing | Execution |
| B06 | Leverage, margin and conversion formulas, stop-out thresholds, liquidation sequencing and negative-balance treatment | Risk and Finance | Demo trading |
| B07 | Exposure measures, thresholds, trading restrictions, scoped emergency controls and approval authority | Risk and Dealing | Demo trading |
| B08 | Position model, realized and unrealized P&L, commissions, financing and rollover policy | Dealing and Finance | Positions and valuation |
| B09 | Customer and broker charts of accounts, posting events, demo funding policy and reconciliation sign-off | Finance | Demo funding and first trade |
| B10 | Onboarding and KYC/AML, complaints, disclosures, client-money arrangements and reporting obligations | Legal, Compliance and Finance | Relevant workflows and launch approval |
| B11 | Payment providers and currencies, deposit/withdrawal controls, refunds and dispute reconciliation | Finance and Compliance | Live payments |
| T01 | Final engine runtime, decimal scale and rounding, overflow handling and serialization contracts | Engineering and Finance | Domain implementation |
| T02 | Database ownership, transaction isolation and locking, migration tooling, audit durability and retention | Engineering, Finance and Security | Trading persistence |
| T03 | Identity provider, account/staff authorization model, MFA and privileged access review | Security and Engineering | Authentication implementation |
| T04 | API/event schemas, message durability and recovery, sequencing and WebSocket reconnect strategy | Engineering | Service integration |
| T05 | Hosting provider and region, data residency, secrets, CI/CD and environment isolation | Operations, Security and Compliance | Shared demo deployment |
| T06 | Demo load and latency targets, availability, recovery objectives, market-data gap alerts and runbooks | Operations, Engineering and Dealing | Demo acceptance |
| T07 | Workspace/build tooling, dependency versions, contract generation and native test runner | Engineering | Application scaffolding |

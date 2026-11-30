# Unresolved decisions

The confirmed direction is recorded in the [production brokerage roadmap](PRODUCTION_BROKERAGE_ROADMAP.md). All decisions below remain open unless formally approved. Record owner, approvers, evidence, jurisdiction/account/instrument scope, effective date and review date. Reviewed proposals do not become defaults by appearing here.

| ID | Decision | Suggested owner | Needed before |
| --- | --- | --- | --- |
| B01 | Legal entity, target and excluded markets, customer eligibility, licensing and permitted products | Legal and Compliance | External pilot or live launch, as applicable |
| B02 | Approved instruments, asset class, currencies, contract sizes, lot ranges and steps, tick sizes and values, precision, sessions and breaks, and per-symbol execution eligibility | Product and Dealing | Demo pricing and orders |
| B03 | Market-data vendor, permitted display and replay rights, fallback feed and freshness rules | Dealing and Legal | Feed integration |
| B04 | Variable spread method, markup bounds and attribution, instrument/account-type precedence, approvals and activation history | Dealing and Risk | Executable quotes |
| B05 | Instant-execution eligibility, exact requested price validation, explicit requote acceptance and expiry, rejection, price gaps, time-in-force, fill granularity and pending-order trigger semantics | Product and Dealing | Execution |
| B06 | Fixed/dynamic and initial/maintenance margin, leverage precedence, conversion, jurisdiction overrides, margin call and stop-out, closeout sequencing and negative-equity treatment. Proposed 100%/50% require approval. | Risk and Finance | Demo trading |
| B07 | Exposure measures, thresholds, trading restrictions, scoped emergency controls and approval authority | Risk and Dealing | Demo trading |
| B08 | Position model, realized and unrealized P&L, commissions, financing and rollover policy | Dealing and Finance | Positions and valuation |
| B09 | Customer and broker charts of accounts, posting events, demo funding policy and reconciliation sign-off | Finance | Demo funding and first trade |
| B10 | Onboarding and KYC/AML, complaints, disclosures, client-money arrangements and reporting obligations | Legal, Compliance and Finance | Relevant workflows and launch approval |
| B11 | Payment providers and currencies, deposit/withdrawal controls, refunds and dispute reconciliation | Finance and Compliance | Live payments |
| B12 | Vexel-controlled native crypto custody and manual withdrawal approval are confirmed. Approve live assets and networks, finality and reorg policy, blockchain screening, wallet validation, refunds, approved beneficiaries and independent signing controls | Finance, Legal and Compliance | Production crypto integration and staged testing |
| B13 | Custodian or banking arrangements, segregation, control of keys, approved capital, insolvency treatment and safeguarding reconciliation | Finance and Legal | Any real funds or launch |
| B14 | Protective orders, trailing calculations, modification rights, partial closes, priority, gap behavior and the mark/trigger side for every instrument | Product, Dealing and Risk | Protective execution |
| B15 | Customer lifecycle and classification by market, account types, leverage permissions, statements, complaint handling and staff approval segregation | Product, Legal, Compliance and Operations | Staged operational workflows |
| B16 | Independent release authority, evidence, reporting obligations, incident escalation and activation or rollback scope by entity and territory | Legal, Finance, Risk, Security and Operations | Production release decision |
| T01 | Final engine runtime, decimal scale and rounding, overflow handling and serialization contracts | Engineering and Finance | Domain implementation |
| T02 | Database ownership, transaction isolation and locking, migration tooling, audit durability and retention | Engineering, Finance and Security | Trading persistence |
| T03 | Identity provider, account/staff authorization model, MFA and privileged access review | Security and Engineering | Authentication implementation |
| T04 | API/event schemas, message durability and recovery, sequencing and WebSocket reconnect strategy | Engineering | Service integration |
| T05 | Hosting provider and region, data residency, secrets, CI/CD and environment isolation | Operations, Security and Compliance | Shared demo deployment |
| T06 | Demo load and latency targets, availability, recovery objectives, market-data gap alerts and runbooks | Operations, Engineering and Dealing | Demo acceptance |
| T07 | Workspace/build tooling, dependency versions, contract generation and native test runner | Engineering | Application scaffolding |
| T08 | Catalogue and policy schemas, version precedence, activation gates, quote-entitlement model, contract and ledger traceability | Engineering, Dealing and Finance | P1 architecture review |
| T09 | Runtime capability gates, provider and staff isolation, demo exclusion from production builds, infrastructure as code, release, monitoring and RPO/RTO verification | Operations, Security and Engineering | Production-shaped staging |

Live integration fixtures in the isolated trade suite supply their own authority, contract, fixed margin, fees, execution terms and account funding evidence. The suite gives no commercial approval. Release still requires approved charts and FX/financing policies, live identity verification, independently verified data rights, collateral and custody evidence, and production restore and monitoring sign-off.

Operations must record the selected staff issuer, API audience, signed MFA assurance claim and key-rotation policy before enabling the OIDC verifier. Staging can use only its independently approved test policies and ledger evidence. Product and Risk must still approve the pending/protective order and liquidation policy before those workflows can be enabled on the isolated writer.

The isolated instruction evaluator requires explicit `executable_side_v1` authorization and a versioned adverse stop-gap cap. Protection also requires explicit current-quote gap handling. The staging risk monitor requires explicit margin-call and stop-out thresholds. Staging liquidation additionally requires a versioned opt-in, priority, quantity and negative-equity hold policy. Commercial liquidation approvals, additional adverse gap and negative-equity treatment, live FX sources and rate selection, and financing calendars remain open.

Staging supports governed test-only FX and financing under reviewed specification versions. Risk and Finance still need to approve commercial calendars and rates, account-wide liquidation, pending-order exposure reservations, entity-wide FX clearing, correction workflows and production functional-currency routing. Commercial FX feed permissions and deployment approvals remain open.

Finance must specify the sources that prove a separately settled FX exposure, partial settlement allocation, realized gain/loss routing, residual realization scope and thresholds, and how approved adjustments enter open periods. Staging functional trade periods and read-only residual reports are implemented.

The staging commission receivable uses explicit test contract authority and cumulative-proportion allocation. Finance still needs to approve commercial evidence sources, payable treatment, settlement suspense and FX clearing mappings, residual journals, and dated corrections. Funding, financing, and trading P&L do not create exposures automatically.

Staging reservations hold pinned fixed margin and instrument lots. Risk and Finance still need approved pending-fee reserves, tiered and maintenance margin, leverage precedence, concentration limits and account-liability currency treatment. Multi-instrument stop-out requires matching opted-in policies. Commercial activation remains a separate decision.

Discovery listings carry no approved CFD terms. Product and Dealing must approve the underlying, contract, calendar and price mapping independently. Provider terms for connection, internal use, display, derived pricing and execution must be established separately. The optional OANDA adapter requires approved account-scoped access.

Review tier scope, aggregate exposure methodology, leverage override precedence and correlation inputs before any wider activation. Verify separate commercial provider connection, history, and display permissions before enabling new sources.

Account overlays use approved contract normalization and preserve mandatory instrument restrictions. Approvals are still required for leverage overrides, dedicated currency/correlation limits, connectivity and mapping authoring, historical backfill/retention, volatility adjustments and source failover. No additional commercial permissions were approved.

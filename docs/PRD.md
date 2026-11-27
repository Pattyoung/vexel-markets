# Vexel Markets Product Requirements Document

**Status** Draft for stakeholder approval  
**Scope** Internal demo MVP and subsequent brokerage capabilities

## 1. Requirements and approval status

**Confirmed (C)** records approved direction and repository invariants. **Proposed (P)** identifies requirements for product approval. **Open (O)** identifies decisions that must be resolved before the affected capability is enabled. **Professional confirmation (R)** identifies questions for qualified advisers in each applicable jurisdiction.

### Confirmed requirements

| ID | Requirement |
| --- | --- |
| C01 | Operate as an independent, pure B-book forex broker. The broker is the counterparty to all customer fills. Prohibit hedging and external execution routing across environments and operational workflows. |
| C02 | Derive executable bid and ask from external market data and approved broker-managed spreads. Preserve provenance and the effective pricing policy. |
| C03 | Support instant internal execution against the referenced quote under approved execution rules. Report success only after the fill commits. |
| C04 | Provide a custom browser-based trading terminal. |
| C05 | Start with demo accounts, virtual funds and simulated trading. Use approved sourced replay for executable demo quotes. Explicitly labeled synthetic prices are isolated test fixtures. Label demo quotes, balances, fills and reports. Gate live trading and real payments on explicit production approval. |
| C06 | Use decimal or fixed-point arithmetic and lossless serialization. Maintain immutable double-entry accounting with separate customer and broker books and complete execution and administrative audit trails. |
| C07 | Require approved trading policies before use. Missing policies block the affected operation. Spread, leverage, margin and stop-out values remain subject to approval. |

The [trading product scope](TRADING_PRODUCT_SCOPE.md) records the confirmed multi-asset target, lot-based order entry and SL/TP calculator direction. The one-instrument demo remains the first delivery milestone.

Related project documents include the [repository rules](../AGENTS.md), [architecture](architecture.md), [roadmap](roadmap.md), and [decision register](open-decisions.md).

## 2. Business requirements

| ID | Proposed requirement | Validation or dependency |
| --- | --- | --- |
| P-B01 | Prove end-to-end internal execution, transparent customer pricing, and daily accounting and exposure oversight in a repeatable demo. | Reconstruct a full order and reconcile its entries from the same recorded run. |
| P-B02 | Start with invited testers using synthetic identities. Evaluate self-directed retail FX customers in approved markets for a future launch. | Product approves personas and eligibility. Legal confirms permitted markets and distribution. |
| P-B03 | Operate Dealing, Risk, Finance and Support workflows with clear ownership, approval of sensitive changes and traceability across teams. | Each privileged workflow has an accountable role and an audit record. |
| P-B04 | Evaluate spread economics, internal dealing gains and losses, and separately disclosed commissions or financing where approved. Report dealing results separately from fee income and reconcile spread attribution within dealing results to prevent double counting. | Finance approves recognitions and attribution. Dealing gains can reverse into losses. |
| P-B05 | Offer a virtual-funds demo account first. Assess future live account tiers, base currencies, eligibility and fee schedules after product and legal review. | Demo accounts are visibly identified in all surfaces. |
| P-B06 | Start with one approved FX pair. Maintain an instrument catalog with quote and base currencies, contract size, increments, trade status and session calendar. | Quotes and orders share the same versioned instrument definition. |
| P-B07 | Provide explicit onboarding states for registration, verification, eligibility and account activation. Capture applicable terms and disclosure versions. | Eligibility gates are enforced server-side. The demo uses synthetic verification data. |

## 3. Customer requirements

| ID | Proposed requirement | Acceptance evidence |
| --- | --- | --- |
| P-C01 | Support registration, contact verification, sign-in, sign-out and recovery. Surface activation and verification status. | A new tester completes onboarding and can recover access without exposing another user's account. |
| P-C02 | Provide MFA enrollment and recovery under the approved identity policy. Let users review and revoke sessions. | Revoked sessions lose API and private stream access. MFA recovery is auditable. |
| P-C03 | Support KYC submission, review, requests for information, approval and decline. Show actionable status with customer-safe reasons. | In the demo, controlled fixtures exercise applicable states without real identity documents. |
| P-C04 | Allow eligible users to provision a trading account and view its currency, status and trading permissions. | Inactive or unauthorized accounts cannot submit orders. |
| P-C05 | Provide deposit and withdrawal requests, amount and currency validation, status tracking, and receipts. Apply approved eligibility and funds checks. | Sandbox payment events reconcile to ledger entries and duplicate events cannot post twice. The MVP uses virtual funding. |
| P-C06 | Support transfers between eligible accounts under common ownership, with available funds checks and linked debits and credits. | A failed transfer creates no one-sided balance change. |
| P-C07 | Provide order entry, confirmation and outcome views. Show open positions, close controls and supported protective-order controls. | A tester can open and close a position and see the recorded prices and result. |
| P-C08 | Provide dated order, trade and transaction history and downloadable account statements with opening and closing balances and itemized movements. | Statement totals reconcile to committed journals. Demo exports are labeled. |
| P-C09 | Provide a support channel and case references with restricted access, ownership, status and escalation. | Support can locate the reported issue by reference under its assigned permissions. |

## 4. Trading requirements

| ID | Proposed requirement | Acceptance evidence |
| --- | --- | --- |
| P-T01 | Display executable bid and ask, spread, instrument, quote freshness and session status. Preserve source and receive times, quote ID and pricing-policy version. | Recorded source data and policy reproduce the displayed quote. Unusable quotes block execution. |
| P-T02 | Accept market orders containing account, instrument, side, quantity, quote reference and idempotency key. Validate increments, trade status, margin and exposure before committing. | Under approved rules, buys reference the ask and sells reference the bid. Concurrent commands respect shared limits. |
| P-T03 | Define instant execution outcomes for the referenced quote. Return a committed fill, reason-coded rejection or explicit requote under approved rules. Require affirmative acceptance of a valid requote before executing on it. | Stale quotes, changed prices, expired requotes and insufficient margin exercise approved outcomes. A timeout triggers order lookup and safe retry. |
| P-T04 | Support approved limit and stop pending orders with create, amend, cancel, expire and trigger states. Specify trigger side, session, gaps and execution behavior by order type. | Concurrent trigger and cancel yield one authoritative outcome. Restart and replay do not duplicate fills. |
| P-T05 | Support stop-loss and take-profit instructions with visible trigger levels, modification history, and approved gap and paired-order behavior. | A closed position cannot trigger its protection again. Each trigger records the governing quote and policy. |
| P-T06 | Show open position quantity, entry price, mark, floating P&L and margin. Support approved close quantities and preserve closed positions and realized outcomes. | Open and closed quantities reconcile to fills under the approved position model. |
| P-T07 | Show trading history including orders, fills, rejected or expired outcomes, times, quantities, fees and linked position IDs where applicable. | Customer and staff views derive from the same authoritative outcome. WebSocket reconnect recovers current state. |

## 5. Administrative requirements

| ID | Proposed requirement | Acceptance evidence |
| --- | --- | --- |
| P-A01 | Search and review customers, verification status and accounts. Restrict, reactivate or change permissions only through approved workflows. | Privileged actions require reasons and record actor, time and prior and resulting state. |
| P-A02 | Monitor source feed status and quote provenance. Propose, approve, version and schedule spread changes with effective times and scope. | Unauthorized changes fail. Historical executions resolve to the original policy version. |
| P-A03 | Monitor order states, fills, rejects and requotes. Trace each decision from quote and policy through position, dealing book and journals. | Staff can reconstruct a trade by order or correlation ID. |
| P-A04 | Show gross and net internal exposure by approved dimensions, valuation freshness, risk utilization and separate realized and unrealized dealing P&L. | Reported exposure ties to broker-side positions and dealing P&L reconciles under the approved valuation method. |
| P-A05 | Surface risk alerts and permit scoped, approved internal restrictions. Record restriction activation and release with effect on open and new orders. | Restricted activity is enforced at execution and appears in the audit trail. |
| P-A06 | Provide Finance with funding queues, ledger views, reconciliation breaks and linked reversal workflows. | Adjustments use approved journal events with reason and reference. Posted entries remain immutable. |
| P-A07 | Provide least-privilege staff permissions for Support, Dealing, Risk, Finance, Compliance and Audit. Restrict audit search and export and document separation of sensitive approvals. | A role matrix covers permitted and denied actions, including policy changes and ledger access. |

## 6. Financial requirements

These definitions describe the proposed metrics. Finance and Risk must approve their formulas, settlement currency conversion, marking, rounding, fee timing and treatment of reservations before implementation.

| ID | Proposed requirement | Acceptance evidence |
| --- | --- | --- |
| P-F01 | Show account balance from posted customer ledger movements. Show equity from balance and approved unrealized valuation and adjustments. | Published balance and equity can be recomputed as of a stated timestamp. |
| P-F02 | Show used margin for approved commitments and free margin available after the applicable requirements and reserves. Use the same policy in pre-trade checks. | The terminal and engine agree for the same snapshot and policy version. |
| P-F03 | Calculate floating P&L from open quantities and approved marks and conversions. Recognize realized P&L on closure under the approved cost-basis method. | Golden cases cover both directions, rounding, losses and stale marks. |
| P-F04 | Apply and itemize approved commissions and financing with the applicable schedule, amount, currency and posting time. | Retried fee events post once and statements disclose each charge. |
| P-F05 | Post immutable double-entry journals balanced within each book and currency. Separate customer and broker accounts and permissions. Link the trade, broker-side position, journal entries, audit records and outbox to the same business event. | A partial failure cannot expose a success without the required durable records. Corrections use linked reversals and replacement postings. |
| P-F06 | Reconcile orders, fills, positions, dealing entries, customer balances and broker balances. Reconcile future payments to provider and bank evidence where applicable. Track breaks through resolution and approval. | A reconciliation run identifies injected discrepancies and yields reproducible totals. |

## 7. Security requirements

| ID | Proposed requirement | Acceptance evidence |
| --- | --- | --- |
| P-S01 | Use centrally managed authentication with short-lived sessions or credentials, revocation, secure recovery and abuse throttling. Require MFA for privileged staff. Define customer MFA and step-up triggers before sensitive workflows go live. | Tests cover credential abuse, session revocation and privileged MFA enforcement. |
| P-S02 | Enforce RBAC and object ownership on every protected API operation and WebSocket subscription. Validate inputs, authenticate service calls, rate-limit abuse and handle replay safely. | Cross-account requests, forged roles and unauthorized subscriptions are denied. |
| P-S03 | Protect data in transit and at rest, segregate environments, restrict secret access, and minimize personal data in logs and fixtures. | Tests verify that demo environments cannot access production systems and that secrets are absent from browser bundles and logs. |
| P-S04 | Retain complete append-only execution and administrative records, including actor, timestamps, correlation IDs, reasons and referenced versions. Restrict access and audit sensitive exports. | Authorized staff can reconstruct events without exposing secret values or unrelated customer data. |

## 8. Regulatory requirements requiring professional confirmation

Legal and Compliance must obtain qualified confirmation for each entity, target market and distribution channel before the applicable external pilot or launch. The resulting obligations must be translated into approved product requirements with evidence and an accountable owner.

| ID | Professional confirmation required |
| --- | --- |
| R01 | Confirm legal entity, permitted jurisdictions and customer classifications, licensing, product classification, marketing restrictions and compatibility of the B-book, no-hedging and instant-execution model with applicable obligations. |
| R02 | Confirm KYC/AML procedures, verification timing, beneficial ownership where applicable, due diligence, monitoring, escalation and reporting. |
| R03 | Confirm applicable sanctions lists and screening scope, timing, refresh, match resolution, escalation and action requirements. |
| R04 | Confirm client-money safeguarding, custody, segregation, payment eligibility and reconciliation obligations. |
| R05 | Confirm disclosure requirements for counterparty conflicts, execution and requotes, spreads, charges, leverage and risk, and any required delivery and acknowledgement evidence. |
| R06 | Confirm privacy notices, lawful handling, data rights, processor controls, cross-border transfers and incident reporting. |
| R07 | Confirm complaint intake, deadlines, escalation, external redress and reporting. |
| R08 | Confirm record categories, retention periods, access, legal hold, deletion, audit availability and regulatory reporting. |

## 9. Unresolved decisions

Use the [decision register](open-decisions.md) to record approval, effective date and evidence. The entries below include PRD-specific dependencies for stakeholder review.

| ID | Open decision | Accountable roles | Gate |
| --- | --- | --- | --- |
| O01 | Initial customer segment, markets, legal entity, account tiers and eligibility (B01, B10) | Product, Legal, Compliance | Applicable external pilot or launch |
| O02 | Demo symbol, currency, instrument sizes, calendars, source and replay rights, freshness and failure handling (B02–B03) | Product, Dealing, Legal | Quote development |
| O03 | Spread model and approval workflow, accepted order semantics, tolerance, execution expiry, rejection and requote rules (B04–B05) | Dealing, Risk, Product | Executable demo quotes and orders |
| O04 | Leverage, margin, conversions, stop-out, exposure limits, restrictions and liquidation rules (B06–B07) | Risk, Dealing, Finance | Demo execution |
| O05 | Position and lot model, default valuation, commissions, financing, posting rules, funding and reconciliation (B08–B09) | Finance, Dealing | Demo funding and execution |
| O06 | Real payments, transfer eligibility, identity verification and support operating model (B10–B11) | Finance, Compliance, Support | Relevant workflow |
| O07 | Identity and MFA policy, staff role matrix, retention and audit access (T02–T03) | Security, Compliance, Engineering | Relevant demo control |
| O08 | Engine runtime, decimal representation, persistence, contracts, recovery, hosting and performance targets (T01–T02, T04–T07) | Engineering, Finance, Operations | Relevant design or acceptance gate |

## 10. Proposed demo MVP

One invited tester can sign in with a synthetic identity, activate one demo account, receive journal-backed virtual funds, view sourced replay bid and ask for one approved FX pair, and open and fully close a position using one approved market order type. A public entry page identifies the demo. The client portal displays account status and history, and the terminal shows prices, margin and position outcomes. An authorized staff user can review the execution, exposure, dealing P&L, journals, reconciliation and audit trail. This combines the roadmap’s first trade and a minimal customer and staff walkthrough.

**Scope deferred beyond the MVP** includes real identity verification and payments, customer-initiated withdrawals and transfers, pending and protective orders, multiple instruments or account tiers, full statement exports, full support case management and self-service spread editing. The MVP uses a versioned, approved spread configuration. Requote handling follows the approved demo policy, which may require rejection of changed quotes. Risk must approve how margin and adverse scenarios are handled before the demo can accept orders.

**Acceptance scenarios**

1. A new demo customer verifies access, opens a demo account and receives a single approved virtual-funding credit. Repeating the funding request preserves the original outcome and balance.
2. The customer sees sourced, labeled replay quotes and submits a valid order. The terminal reports success after commit and shows the position and updated account metrics. The customer closes the position, and history displays the realized result.
3. An invalid, stale or missing quote, disabled account or insufficient margin produces the approved rejection without a fill or execution posting. A price change follows the approved reject or requote flow.
4. Duplicate commands, racing orders, interrupted responses and event redelivery preserve one authoritative outcome per intent and consistent account and exposure limits. Reconnect restores the current account view.
5. A staff reviewer traces the opening and closing fills to the quotes, rule versions, positions, internal exposure and separate balanced journals. Reconciliation reproduces current balances and flags test discrepancies.
6. A second customer cannot read or trade the first customer's account through HTTP or WebSockets. Staff access follows the approved permission matrix. Simulation remains visible throughout the workflow.

## 11. Development-ready requirements checklist

### Before implementing affected workflows

- [ ] Product, Dealing, Risk and Finance approve the proposed MVP scope and record decisions O02–O05 with effective versions and test examples.
- [ ] Define the demo account lifecycle, fixture identities, funding permissions and staff roles. Approve MFA, session and audit access policies.
- [ ] Specify quote, order, fill, position, risk, journal, audit and outbox contracts, including decimal scales, quote validity, rejection codes, idempotency, and lookup after timeout.
- [ ] Approve test vectors for buy and sell pricing, margin, position closure, P&L, postings, reversals and reconciliation.
- [ ] Approve replay data rights, deterministic demo scenarios, and measurable latency, recovery and reconciliation acceptance targets.

### Before accepting the demo

- [ ] Demonstrate labeled onboarding, funding, quote display, opening and closing a position, and customer history in Playwright.
- [ ] Verify stale and missing quotes, rejection or requote, timeout recovery, duplicate requests, order races, transaction rollback and event redelivery.
- [ ] Demonstrate balanced journals in both books, reproducible exposure and dealing P&L, and audit traceability from input quote to committed outcome.
- [ ] Verify account isolation, privileged MFA, staff permission enforcement, session revocation and demo environment isolation.
- [ ] Obtain demo sign-off from Product, Dealing, Risk, Finance, Security and Operations. Obtain applicable professional confirmations and separate explicit approval before enabling live trading or real payments.
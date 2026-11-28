# Production integration plan

**Status** Blocked. Architecture and procurement preparation only.

**Prepared** 28 November 2026.

The legal entity, customer perimeter, jurisdictions and regulator remain undecided. Authorization to operate has not been verified. The loopback-only demo uses virtual funds and rejects orders. The open blockers in the [readiness audit](PRODUCTION_READINESS_REPORT.md) and [decision register](open-decisions.md) remain in force.

## Production integration architecture

| Boundary | Proposed design | Evidence to approve |
| --- | --- | --- |
| Customer and staff access | Separate public, customer and staff origins with an approved identity provider. Recheck entitlement and authorization on every protected request and stream subscription. Use privileged MFA and scoped staff roles. | Identity design, market eligibility, role matrix, recovery and isolation tests |
| Reference market data | Isolated read-only feed service with source and session provenance, approved symbol mappings, clock and freshness checks, and sequence validation where documented. Fail closed on gaps or feed loss. Recover only after approved validation. | Official transport specification, signed source schedules, primary and authorized fallback recovery tests |
| Pricing and order flow | Customers receive broker-derived quotes through entitlement-aware distribution. Internal execution is the sole future order path and Vexel is the counterparty. Bind fill, positions, books, risk, audit and outbox to the approved atomic boundary. | Approved quote and execution policy, fill-to-ledger trace and reconciliation, risk and outage tests |
| KYC/AML and sanctions | Separate vendor integration and broker case workflows. Evidence stays in restricted storage. Compliance owns eligibility, exceptions, ongoing monitoring, escalation and reporting. | Approved due diligence and screening policies, legal basis, data agreements and audit evidence |
| Payments and safeguarding | Separate workload and credentials. Validate provider callbacks and durably queue them before processing. Reconcile processor and bank or custodian statements to customer and broker ledgers. Broker-owned rules control posting, reserves, returns and reversals. | Signed cash arrangements, written PSP approval, working reconciliation and dual-control evidence |
| Regulatory exports | Governed read-only snapshots with source lineage, as-of cutoff, versioned mapping, checksum, approval, submission acknowledgement and correction history. | Applicable regulator schemas, deadlines and accepted test files or approved sample evidence |
| Hosting and operations | Evaluate AWS or equivalent. Separate demo, preproduction and production accounts. Use private services, scoped egress, workload identity, managed secrets and independently controlled audit and backup storage. Approve regions and fault domains after residency and recovery review. | Infrastructure as code, residency, key ownership, capacity and recovery demonstrations |

Provider integrations have no external order-routing or hedging interface. Market data is reference-only. Payments carry provider observations, which are not themselves customer ledger instructions. Prefer hosted payment collection if cards are permitted and obtain a scope determination from the acquirer or compliance-accepting entity. [PCI SSC outsourced payments guidance](https://www.pcisecuritystandards.org/faqs/does-pci-dss-apply-to-merchants-who-outsource-all-payment-processing-operations-and-never-store-process-or-transmit-cardholder-data/)

### Provider adapter contracts

The [TypeScript interfaces](../services/api/src/integrations/provider-contracts.ts) define reference market data, identity verification, sanctions screening, payments, callback verification and read-only safeguarding statements. They have no implementations, credentials, endpoints or runtime registration. The existing sourced replay stays separate.

- Preserve decimal strings and UTC timestamps. Validate instrument and currency scales before use. Quote observations retain original and receive time, provider session and documented sequence when available. Retain evidence only within contractual and privacy permissions.
- Check a versioned entitlement manifest before subscribing and before every customer distribution. Capture rights by instrument, use, channel, territory and audience. A data license for internal pricing does not establish permission to publish derived quotes.
- Persist mutation intent, correlation and idempotency before dispatch. Preserve the original reference when a response is unknown. Lookup and reconcile before retry. Where reliable lookup is unavailable, block automated retries and escalate.
- Validate callbacks with the official scheme and verify the environment, recipient and timestamp where specified. Deduplicate on provider and event identity, quarantine conflicts and persist before acknowledgment. Treat delayed and out-of-order observations as reconciliation inputs.
- Use opaque references for customers, beneficiaries and evidence. Resolve them within the corresponding authorized service. Keep raw regulated data and credentials out of generic events, logs and browser bundles.

### Approval sequence

1. Counsel and Compliance confirm proposed legal entity, activity, markets and customer perimeter. Commercial requests vendor documents and negotiated rights and prepares an independent diligence record.
2. Build contracts and use synthetic fixtures offline. No provider connection before official documentation, signed commercial terms covering the use and environment, properly scoped issued credentials and internal authorization are independently verified. First approved connection uses an approved test environment with synthetic data where supported.
3. Rehearse approved workflows, failures, reconciliation, security and audit in preproduction. Stage production infrastructure with provider connectivity and money-moving capabilities disabled.
4. Obtain independent sign-off from Legal and Compliance, Commercial, Finance/Treasury, Risk and Dealing, Product, Security and Operations. Record evidence location, approver, scope, effective date, expiry and residual exceptions. Missing, expired or conflicting evidence blocks launch. Activation requires a separately authorized release decision.

## Vendor evaluation checklist

| Area | Checklist | Required evidence |
| --- | --- | --- |
| Licensed market data | Verify upstream rights, licensing entity, feed construction, instrument coverage across target asset classes, price semantics, timestamps, sessions, corporate actions, symbol changes, quality and fallback coverage. | Signed venue/source schedules, approved symbol mapping and test samples |
| Customer redistribution | Confirm real-time display, non-display pricing, derived executable quotes, web/mobile/streaming, chart history, replay, caching, exports, attribution, territories, audience scope, metering and termination/deletion rights. | Signed clauses and a versioned source-to-use entitlement matrix with positive and negative tests |
| Feed connectivity | Confirm documented protocols, endpoints, authentication, connectivity limits, onboarding, quotas, timestamps, sequence and backfill, failover rules and SLAs. Test fail-closed behavior, data gaps, stale quotes and session recovery. | Vendor certification where available, sample connectivity and failure evidence |
| KYC/AML | Confirm supported jurisdictions, document languages, KYB/beneficial ownership as applicable, ongoing monitoring, manual review, accuracy controls, case recovery and evidence retention/deletion. | Signed data processing agreement, subprocessor list, legal basis and representative acceptance corpus |
| Sanctions screening | Verify applicable lists, freshness and versioning, transliteration and name matching, rescreen triggers, outage behavior, evidence and human disposition. Treat PEP and adverse-media outcomes separately where required. | Approved list matrix and positive, negative and inconclusive test cases |
| Payment provider | Obtain written acceptance for the exact brokerage entity, products, jurisdictions and rails. Verify collection, payout and beneficiary controls, charges, reserves, refunds, disputes, settlement, idempotency and reconciliation files. | Underwriting approval, signed terms, settlement samples, unknown-outcome and duplicate tests |
| Customer funds | Confirm approved institution, account title and segregation, permitted cash flows, currencies, settlement, safeguarding and insolvency treatment. Verify independent statements and escalation. | Counsel confirmation, account agreements, acknowledgment where applicable and reconciliation evidence |
| All vendors | Review pricing, business continuity, audit rights, control evidence, incident communications, change notice, subprocessors, concentration, exit, portability and contract termination. | Responsibility matrix, assurance evidence, contacts and tested exit plan |

CME and dxFeed are examples of public market-data material to review. They establish neither eligible coverage for Vexel nor redistribution rights. [CME information policies](https://www.cmegroup.com/market-data/license-data/information-policies.html) · [dxFeed composite FX description](https://downloads.dxfeed.com/marketing/dxFeed_Composite_FX_Feed.pdf)

Sumsub and Adyen are examples of published sandbox, callbacks and idempotency documentation. No vendor was selected, contacted or connected. [Sumsub sandbox](https://docs.sumsub.com/docs/test-in-sandbox) · [Sumsub webhooks](https://docs.sumsub.com/docs/webhooks) · [Adyen webhook security](https://docs.adyen.com/development-resources/webhooks/secure-webhooks) · [Adyen idempotency](https://docs.adyen.com/development-resources/api-idempotency/)

## Security checklist

- [ ] Approve architecture, threat model, data flows, identity boundaries, staff MFA, scoped privileges and separation of duties.
- [ ] Test account isolation, revocation, webhook trust, browser origin controls, payout approval and unknown-outcome recovery.
- [ ] Separate database, migration, backup, audit and workload identities. Protect keys, rotate credentials, restrict egress and rehearse credential compromise.
- [ ] Approve encryption, evidence retention, redaction, regulated data transfers, entitlement enforcement and immutable audit access.
- [ ] Review infrastructure and build provenance. Scan dependencies, images and secrets. Commission independent testing in a sanctioned representative environment and retest findings.

Use an agreed application verification profile and an accountable security governance framework. [OWASP ASVS](https://asvs.owasp.org/) · [NIST Cybersecurity Framework](https://www.nist.gov/cyberframework)

## Operational readiness checklist

- [ ] Approve regions, residency, vendor connectivity, capacity, escalation, on-call roles, maintenance, staffing and business continuity.
- [ ] Define and test monitoring for quote age, feed gaps, broker quote lag, rejects, risk alerts, journal imbalance, inbox/outbox lag, settlement breaks, case backlog, sanctions-list freshness and entitlement failures.
- [ ] Prepare support runbooks for verification holds, outages, unknown requests, payment disputes, reconciliation breaks, complaints, privacy and notifications. Record contacts and train staff.
- [ ] Run three-way reconciliation of customer ledger, processor and approved safeguarding records. Verify completeness, book separation, unmatched items, resolution and Finance sign-off at approved cutoffs.
- [ ] Approve recovery time and recovery point objectives by workflow. Test encrypted off-host restore, point-in-time recovery, regional and vendor failure, queue replay, backup segregation, rollback and reconciliation before reopening.
- [ ] Evidence workload testing and failover against approved objectives. The local audit restart and cold copy do not establish production recovery.

Select recovery objectives based on business impact and prove them with drills. [AWS recovery objectives](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel13-bp01.html) · [AWS recovery drills](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel13-bp03.html)

## Regulatory dependency checklist

Confirm every applicable requirement with qualified advisers for each entity, product, channel, customer class and market. International standards and list sources support diligence. Applicable obligations depend on jurisdiction. [FATF Recommendations](https://www.fatf-gafi.org/en/publications/Fatfrecommendations/Fatf-recommendations.html) · [UN consolidated list](https://main.un.org/securitycouncil/en/content/un-sc-consolidated-list) · [OFAC list service](https://ofac.treasury.gov/sanctions-list-service)

- [ ] Confirm legal permissions, product classification, B-book and execution rules, marketing restrictions, disclosures and approved customer markets. Verify scope with counsel and the applicable authority.
- [ ] Approve CDD/KYB, beneficial ownership, sanctions and AML processes, rescreening, outsourcing, privacy, retention and cross-border processing. Assign responsible officers.
- [ ] Approve safeguarding, custody, customer disclosures, reconciliation controls, cash rails, institutional contracts and insolvency treatment.
- [ ] Build the reporting register. Document applicable financial, capital, transaction, client-asset, incident and suspicious-activity filings by legal basis, owner, schema, cutoff, time zone, deadline, recipient, acknowledgement, correction and retention. Validate permitted test samples.
- [ ] Confirm complaints, customer support, vendor audit rights and incident notification duties. Record independently verified approvals and evidence of all launch gates.

**Production launch, real-money execution, deposits and withdrawals remain blocked.** The plan and adapter contracts grant no authorization to operate.

See [compliance design](COMPLIANCE.md), [security design](SECURITY.md) and [system architecture](SYSTEM_ARCHITECTURE.md).

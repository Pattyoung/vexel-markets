# Compliance architecture

**Status** Design for review. The [PRD](PRD.md) records R01–R08 as questions for qualified advisers. Legal and Compliance must confirm applicable obligations for the entity, instruments, customers, countries and distribution channels before the relevant external pilot or production approvals. This design sets no jurisdiction-specific legal requirements, retention durations or reporting deadlines.

## Controls and evidence

| PRD reference | Proposed system capabilities | Professional confirmation |
| --- | --- | --- |
| R01 | Track approved market and account eligibility versions, entity and product scope, blocked regions, pilot scope and activation decisions. | Licensing, product classification, marketing rules and whether pure B-book operation, instant execution and the no-hedging model are permitted in each market. |
| R02 | Version identity verification records, case reviews, evidence pointers and decision history. Support monitoring cases, escalation and a restricted review queue. | Required identity and ownership evidence, due diligence and ongoing monitoring, eligibility gates and reporting responsibilities. |
| R03 | Store sanctions check provenance, result, version, reviewer and case resolution. Restrict disclosure of internal match analysis. | Applicable lists and subjects, screening events, refresh policy, match handling and reporting. |
| R04 | Attribute funds to customer accounts and reconcile book, provider and bank records. Track permitted payment states, approvals and evidence. | Safeguarding, custody or segregation duties and approved settlement, reconciliation and handling arrangements. Logical books support accounting separation. Actual client-money arrangements require independently approved banking and operational controls. |
| R05 | Deliver versioned statements and disclosures and capture acknowledgement evidence. Preserve traceability of spreads, charges, execution outcomes and material changes. | Required language, content, timing and format for counterparty conflicts, pricing, risk, margin and execution disclosures. |
| R06 | Maintain data inventory, purpose and access controls, approved evidence storage, data-rights workflow and incident records. | Applicable privacy requirements, processor terms, cross-border restrictions and notification duties. |
| R07 | Capture complaints with receipt and event times, secure notes, ownership, escalation and resolution evidence. | Complaint definitions, deadlines, reporting and external redress mechanisms. |
| R08 | Classify records, preserve audit and ledger traceability, support legal holds and controlled disposition, and keep regulator access and reporting evidence. | Retention schedules, legal holds, archiving, deletion exceptions and report formats and timing. |

## Release gates

For an internal demo, use synthetic identities and virtual funds with sourced replay permitted for the intended use. Restrict access to approved testers and label demo data and outcomes. Before any external pilot, record the approved scope, distribution, disclosure, privacy and market-data entitlements. Stay within those approvals.

Before live activity, obtain documented approval from Legal, Compliance, Product, Risk, Dealing, Finance, Security and Operations. Record jurisdiction and product decisions, verification and sanctions procedures, disclosures, client-money and settlement arrangements, vendor rights, approval owners, operational readiness and evidence location. Gate capabilities per approved market and account type. Maintain an obligations register linking each adviser-approved requirement to an owner, affected workflow, test or operational procedure, evidence and review date.

On policy changes, preserve historic applicability and evidence, approve the effective time and show outstanding transitions. The deployment decision and applicable approvals are auditable. See [security controls](SECURITY.md), the [financial ledger](FINANCIAL_LEDGER.md) and the [decision register](open-decisions.md).
# Vexel Markets production readiness audit

**Audit date** 28 November 2026

**Baseline** Git ade83ae, with remediation in the current patch

**Decision** No-go for production and for any demo that promises executable trading. The supported scope is the isolated, loopback-only demo with virtual funds, sourced replay, and order admission.

## Scope and evidence

Reviewed the repository instructions, product requirements, decision register, architecture and roadmap, API contracts, database migrations, security and compliance design, trading, pricing, execution, dealing and risk designs, ledger design, frontend and demo integration documentation, and application, package, and test code. The reviewed artifacts describe intended future behavior as well as current behavior. This report distinguishes deployed behavior, fixture coverage, and deferred design. No production environment, credentials, licensed feed dataset, payment provider, hosting configuration, or operational backups were supplied. The review does not constitute regulatory approval or deployment certification.

The integration suite uses isolated PostgreSQL, the API, and the real web proxy implementation. Synthetic examples are test fixtures. The production build is a compilation check. The browser smoke test covers the mobile terminal sign-in gate. The parallel read sample is a correctness smoke check without an agreed workload or SLA.

## Verification results

- Workspace build completed successfully for the backend and all four Next.js apps.
- Six frontend and 25 backend unit tests passed. Both PostgreSQL integration suites passed with three test cases.
- The PostgreSQL rehearsal confirmed an unavailable interval, preserved committed operation, order, audit and aggregate-balance values after restart, then booted a cold copy from a separate directory and matched the same values.
- One mobile Playwright smoke test passed in Edge against the built terminal. It verified the unauthenticated session gate and absence of fixture trading.
- The production dependency advisory scan returned no known vulnerabilities at audit time. A targeted tracked-file check found no matching private-key or selected credential signatures. These checks are limited to their advisory sources and patterns.

## Findings

| ID | Severity | Status | Finding and disposition |
| --- | --- | --- | --- |
| C01 | Critical release blocker | Open | The execution API always records rejection. No authoritative fills, requotes, pending orders, SL/TP, position lifecycle, trade journals, margin checks or risk enforcement are enabled. Finish B02–B09 approvals and prove the atomic execution-to-ledger path before enabling fills. The browser fixture is isolated from the integrated terminal. |
| C02 | Critical release blocker | Open | Production jurisdiction, compliance, legal, market-data rights, customer identity and real-money controls lack approval or operational evidence. No real-money or live setting is authorized. See B01, B03 and B10–B11. |
| H01 | High | Remediated for new demo postings | Balance and ownership safeguards were enforced by the API, while PostgreSQL could accept a balanced financial posting without independently preventing overdraft or requiring matching audit evidence. Migration 005 locks operation accounts, verifies actor ownership, and checks that the final source balance is nonnegative and exactly one matching audit record exists at commit. Regression cases cover atomic rollback. Review existing database history separately before upgrading. |
| H02 | High | Open | The supported database role is documented as SQL grants. Integration exercises a temporary database owner, so deployed role grants, ownership, secret access, privilege separation, transport and provisioning have no deployment-level evidence. Database owners still have administrative control over constraints and audit storage. Provision and test dedicated service roles and separately controlled audit evidence. |
| H03 | High | Open | The demo uses invitation-based fictional identity, bearer sessions, staff TOTP, and in-process throttling. Identity provider integration, secret encryption and rotation, distributed abuse controls, recovery and revocation operations, and separate staff and customer deployment boundaries require design and verification. Local browser sessions share a hostname across ports. |
| H04 | High | Open | No production backup retention, recovery-point or recovery-time objectives, encrypted restore or audit continuity drill was demonstrated. A local restart and cold-copy restore preserved the sampled committed records. Off-host backups, failover and point-in-time restoration remain operational gates. |
| H05 | High | Open | Dealing allocations have an internal writer seam, but no authoritative execution writer is connected. Contract version and execution IDs are trusted inputs at that seam. Require authoritative linkage, commit-time reconciliation and a tested approved correction flow before activation. |
| M01 | Medium | Remediated | The UI gateway previously buffered an entire POST before rejecting excessive size. It now checks declared size and incrementally reads a bounded body. The regression suite checks same-origin enforcement and oversized-body rejection. Infrastructure request timeouts and connection quotas remain deployment concerns. |
| M02 | Medium | Open | Ambiguous request recovery in the browser keeps the original key only while the workspace is mounted. Backend receipts are durable. A page reload or storage loss requires an approved and tested customer recovery flow before unattended usage. |
| M03 | Medium | Open | Replay is single-writer and snapshot WebSockets poll PostgreSQL per connection. There is no measured capacity, replay failover, backpressure benchmark or production-grade operational alert delivery. Validate reconnect and session revocation under realistic load and add operational runbooks. |
| M04 | Medium | Open | The risk module computes exact results only from reconciled valuation facts. Realized and unrealized dealing P&L, approved marks and conversion, capital and margin inputs, enforcement and alert dispatch remain disconnected. A fixture calculation is insufficient evidence of operational financial accuracy. |
| M05 | Medium | Open | Reconciliation is limited to local virtual ledger checks and test-assisted dealing comparisons. There is no approved settlement reconciliation, correction writer, client statement generation, or end-to-end outbox recovery. |
| L01 | Minor | Open | Some preview and product documents describe future screens and wider feature scope. Use the demo integration and execution-readiness documents for the delivered scope. Staff reporting caps views at recent records and currently lacks operational export tooling. |

## Test matrix

| # | Area | Result and evidence |
| --- | --- | --- |
| 1 | Authentication | Demo registration, sign-in, staff MFA, replay denial and sign-out are integration-tested. External identity and recovery are open. |
| 2 | Authorization | Customer, operations, catalog, finance and auditor restrictions are exercised. Production role provisioning is unverified. |
| 3 | Customer isolation | Cross-account reads, unauthorized cash transfer and isolated receipt lookup are integration-tested. |
| 4 | Database security | Posting constraints and append-only protections are verified on temporary PostgreSQL. Deployed service-role and operator separation unverified. |
| 5 | API security | Origin enforcement, oversized body, malformed values, auth guards and customer/staff session separation are exercised. No external penetration test was performed. |
| 6 | Ledger integrity | Atomic rollback, nonnegative source balance, ownership and matching audit checks are integration-tested. |
| 7 | Double-entry | Customer and broker journals balance independently. Incomplete posting and edit attempts are rejected. |
| 8 | Duplicate transactions | Concurrent matching virtual deposits return the same receipt and only one journal set. Changed payload conflicts. |
| 9 | Duplicate orders | Concurrent matching admission requests return the original decision. Changed payload conflicts. |
| 10 | Pricing accuracy | Exact tick and spread math verified against synthetic vectors. No licensed feed comparison performed. |
| 11 | Stale price | Expired quote suppression and archive evidence are integration-tested. |
| 12 | Instant execution | Blocked by policy. All backend requests remain admission-only. |
| 13 | Rejections | Invalid quote and unavailable policy cases are integration-tested. |
| 14 | Requotes | Blocked by policy. No behavior enabled. |
| 15 | Positions | Allocation replay, close consistency and exposure reconciliation tested with isolated execution fixtures. No engine-produced positions. |
| 16 | Stop-loss and take-profit | Blocked by policy. No trigger or fill integration. |
| 17 | Margin | Exact combination and limit comparisons tested from supplied fixtures. Operational margin inputs and enforcement are unavailable. |
| 18 | Equity | Fixed-point aggregation tested with supplied fixtures. Production valuation source and account adjustments are unverified. |
| 19 | Exposure | Lot aggregation, mirrored broker exposure, gross and concentration covered by fixture and integration tests. |
| 20 | Broker dealing P&L | Supplied realized, unrealized and stress inputs are tested. An approved valuation and journal path is unavailable. |
| 21 | Risk limits | Fixture evaluator warnings and restrictions tested. Runtime action and alert dispatch are blocked. |
| 22 | WebSocket reliability | Authenticated quote and incident delivery tested. Sustained reconnect and revocation behavior under load is unverified. |
| 23 | Concurrent orders | Concurrent retries and duplicate prevention tested for admissions. Concurrent fills are unavailable. |
| 24 | Market-data interruption | Stale feed, disconnected head, and validated recovery are exercised through tests. No external provider failover test. |
| 25 | Database failure recovery | Transaction rollback and receipt lookup tested. Embedded cluster shutdown, unavailable interval and restart passed separately. Crash recovery and failover are unverified. |
| 26 | Audit integrity | Audit evidence required at cash posting commit. Immutability, rejection correlation and trade evidence scope tested. Independent retention and tamper evidence remain open. |
| 27 | Backup and disaster recovery | Local cold-copy restore passed from a separate data directory. Off-host backup, encryption, point-in-time restore and disaster failover remain unverified. |
| 28 | Load performance | A 16-request concurrent read smoke check and order/cash concurrency tests exercise consistency. Production throughput, percentiles, sustained load and capacity are unverified. |

## Release gates

1. Resolve and approve B01–B11 and the applicable technical decisions in the [decision register](open-decisions.md). Keep live payments and execution disabled before explicit approval.
2. Prove an end-to-end internal buy and sell using an approved sourced quote, with recorded order, fill, account and broker positions, financial postings, risk decision, audit and durable outbox. Test requote and protective orders where approved.
3. Exercise runtime database roles, staff and customer identity boundaries, secret custody, dependency patching, audit retention and incident response in the target environment.
4. Validate backup restore and queue recovery with reconciled journals and positions. Establish measurable recovery and load targets and pass a representative workload before any release decision.

See [execution readiness](EXECUTION_POLICY.md), [financial ledger](FINANCIAL_LEDGER.md), [risk management](RISK_MANAGEMENT.md) and [demo integration](DEMO_INTEGRATION.md).

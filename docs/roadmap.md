# Implementation roadmap

The [production brokerage roadmap](PRODUCTION_BROKERAGE_ROADMAP.md) sets the development priority for the production-capable CFD platform. The existing demo remains the regression baseline. Demo functionality does not satisfy the production release gates.

| Stage | Work | Exit evidence |
| --- | --- | --- |
| P0. Decisions and contracts | Assign approvers, agree catalog and policy versioning, decide write ownership and environment boundaries | Approved ADRs and decision evidence for the next increment |
| P1. Catalog and isolation | Extend the registry with versioned draft and approval workflows. Establish segregated staging and release controls. | Existing demo regression passes. Multiple asset classes are represented without enabling trading |
| P2. First approved staged execution | Quote, buy/sell, explicit requote, close, positions, margin, broker exposure and accounting | Reproducible sourced replay with reconciled atomic execution and adverse-case evidence |
| P3. Trading breadth | Expand instrument coverage, pending and protective orders, closeout and operational workflows | Approved per-instrument and jurisdiction policy coverage and concurrency tests |
| P4. Customer and crypto integration | Approved identity and KYC/AML, account lifecycle, crypto verification and reconciliation, operator tools | Authorized test integrations, ledger separation and audited exception handling |
| P5. Operational readiness | Security, production-shaped load, restore, failover and reporting drills | Independent evidence against approved targets and release controls |
| P6. Independent release decision | Verify authorization, commercial terms, capital, custody, finance, security and operational readiness | Explicit scoped launch approval. Real capabilities stay disabled until authorized |

P4 design can proceed in parallel with catalog and execution work. The first trading milestone remains a single approved staged instrument to verify the financial path. The catalog and architecture must support the wider multi-asset target.

The [decision register](open-decisions.md) records open approval items. The [demo integration guide](DEMO_INTEGRATION.md) and [readiness audit](PRODUCTION_READINESS_REPORT.md) describe the implemented baseline and its limits.

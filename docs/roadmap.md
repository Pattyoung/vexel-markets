# Implementation roadmap

| Phase | Work | Exit evidence |
| --- | --- | --- |
| 0. Foundation | Repository structure, operating rules, architecture and decision register | Documents agree on scope and dependencies |
| 1. Contracts and tooling | Approve initial demo policies, define quote/order/ledger contracts, evaluate engine runtimes, set up Docker and CI | Approved minimum policy set, repeatable environment and decimal compatibility tests |
| 2. Identity and demo accounts | Set up authentication, staff roles, customer and trading-account lifecycle, and journal-backed demo funding | Ownership and staff access tests pass and demo balances reconcile |
| 3. First internal trade | Replay sourced data for one approved symbol, apply versioned pricing and risk rules, and execute an approved order type | A committed fill updates positions, both books and audit. Invalid quotes, races and retries leave consistent state |
| 4. User-facing demo | Build website, client portal, trading terminal and admin views. Add real-time recovery, exposure monitoring and reports | Playwright verifies the customer journey, staff permissions and state recovery |
| 5. Pilot and readiness | Test realistic load, redelivery, restore and reconciliation. Exercise simulated payment events and operational incident scenarios | Agreed demo acceptance criteria and operational evidence are signed off |
| 6. Separate production approval | Resolve jurisdiction, licensing, disclosures, client money, market-data rights, payments, controls and operational obligations | Explicit production approval before any real order or funds are enabled |

The first implementation milestone is one reproducible demo order traced from a sourced quote to the customer position, broker-side exposure and balanced journals. Resolve the applicable items in the [decision register](open-decisions.md) before enabling the path.

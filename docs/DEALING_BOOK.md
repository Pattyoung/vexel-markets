# Internal B-book dealing book

The local demo book projects supplied execution allocations. The execution service currently rejects all orders, so the staff reports remain empty until an approved fill writer is connected. There is no HTTP ingestion endpoint. Fixtures run only inside tests.

The future authoritative execution writer calls DealingBook.record with its PostgreSQL transaction and verified execution and allocation IDs, matching broker quote, account, instrument, position version, approved contract version, signed lot movement and resulting signed customer lots. It must establish execution provenance and required ledger and audit postings in that same transaction. The projection does not decide allocations, netting, closing order, prices, fees or valuation. For a multi-position fill, the writer must acquire position locks in deterministic order and submit all allocations atomically.

Execution ID and allocation sequence identify one immutable entry. Matching redelivery is a no-op. Changed data under the same identity, skipped position versions, changed position scope, inconsistent lot math and quote/instrument mismatches fail. PostgreSQL rejects changes to posted events. The book derives current positions from the latest version, and history from the append-only events. Use a separately approved correction event model before accepting trade corrections.

## Staff monitoring

- GET /v1/admin/dealing/exposure accepts optional instrumentId and customerId filters. Omitting customerId gives instrument totals. It returns long and short magnitudes, signed customer and broker net lots and gross lots. Each row is scoped to an instrument and contract version.
- GET /v1/admin/dealing/instruments/:instrumentId/positions returns open positions with opposite signed customer and broker lots.
- GET /v1/admin/dealing/instruments/:instrumentId/history returns recent allocation movements and provenance.

Operations, Finance and Auditor roles may read the reports. Responses are demo-only. Each endpoint returns up to 100 rows. Do not sum lots across instruments or contract versions as a monetary exposure measure. For 15 customer long lots and 9 customer short lots in the same scope, customer net is +6, broker net is −6, and gross is 24 lots.

## Reconciliation and valuation

Run reconcileBook against independent execution allocations and customer position snapshots from the same consistent cutoff. It identifies missing, extra or changed allocation identities and open position discrepancies. Independent sources must cover the same scope and include version and contract references. The existing fill boundary must be connected before an operational reconciliation can run.

Realized and unrealized P&L remain unavailable pending approved position allocation, valuation, translation and posting rules under B08–B09. The reports return explicit null amounts. See [risk management](RISK_MANAGEMENT.md), [financial ledger](FINANCIAL_LEDGER.md) and [execution readiness](EXECUTION_POLICY.md).

# Demo execution readiness

**Status** Order admission and rejection are implemented. Execution policy approval is pending. No fill, requote, pending order, position change or financial posting can result from this path.

The engine contract remains pure B-book with instant internal execution. Vexel is the sole counterparty. Quotes originate in the broker pricing module. The implementation contains no external execution or hedging path.

## Available API

| Method | Path under /v1 |
| --- | --- |
| POST | /accounts/:accountId/orders |
| GET | /accounts/:accountId/orders with an optional before cursor |
| GET | /accounts/:accountId/order-requests/:key |

A submission uses the authenticated customer, Idempotency-Key, instrumentId, quoteId, type, side, lots and requestedPrice. Lots and requested price are positive decimal strings. The receipt distinguishes a stored quote's displayed side price from the submitted request price. The receipt has explicit null execution fields. HTTP 201 records an order decision with status rejected. Authentication, malformed input and ownership failures are HTTP errors. Matching retries return the committed decision. Changed requests with the same key return 409. After an uncertain response, use lookup or retry the original key.

The service locks the actor, customer and account before reading the idempotency record. It uses the existing broker quote guard to check the listed instrument, quote head, active pricing policy and expiry against PostgreSQL time. It rejects even a usable quote until the remaining policies are approved. The decision and linked audit record commit together.

## Decisions blocking execution

- Product and Dealing approve order types, target quote handling, rejection or requote lifecycle, quote deviation rules, order expiry and fill granularity.
- Risk, Dealing and Finance approve margin and valuation, exposure, account permissions, trading sessions, position sizing and allocation, and the required checks at order and trigger time.
- Product, Dealing and Risk approve pending and protective order trigger sides, stop distances, gap behavior, amendments and conflicts such as simultaneous triggers.
- Finance approves opening and closing posting maps, reconciliation and required fill-linked journals across customer and broker books.
- Engineering agrees the atomic fill, position, journal, audit and outbox boundary. Only a committed transaction may confirm execution.

See the [decision register](open-decisions.md), [trading rules](TRADING_RULES.md) and [pricing policy](PRICING_POLICY.md). The existing browser fixture remains separate from backend execution.

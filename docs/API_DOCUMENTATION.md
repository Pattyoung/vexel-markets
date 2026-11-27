# API documentation

**Status** Proposed version 1 contract. Routes marked **Later** are planned and disabled in the demo MVP. See the [PRD](PRD.md), [security design](SECURITY.md) and [trading rules](TRADING_RULES.md).

## Conventions

HTTPS, JSON and a /v1 prefix. Publish reviewed OpenAPI and event schemas before code generation. Opaque identifiers and UTC timestamp strings are stable across services. Financial fields use plain decimal strings with schema-defined units, scale and bounds. Reject scientific notation and excess precision. Derive demo mode and actor from trusted server context. Never accept a client-supplied fill price, staff role or account owner. Use cursor pagination with stable ordering and authorization on each page. Responses include a correlation ID. Errors include a stable code, customer-safe message and retry indication where applicable.

The API accepts authenticated customer and staff sessions on separate origins. Engine endpoints accept service identities and verifiable, audience-bound delegated actor context. Endpoints check resource ownership and permission even when the path contains a valid identifier.

## Routes

| Method and path under /v1 | Scope | Contract |
| --- | --- | --- |
| POST /onboarding/registrations | Invited tester | Register via identity flow. Return application status and next action. |
| GET /me, GET /me/onboarding | Customer | Identity details, eligibility and verification status. |
| POST /me/verifications | Customer, Later | Start verification and obtain restricted evidence submission instructions. |
| GET, POST /accounts | Customer | List owned accounts or request a demo account. Return id, currency, state and version. |
| GET /accounts/{accountId} | Owner | Account snapshot with balances, margin metrics, valuation freshness and account version. |
| GET /instruments, GET /instruments/{instrumentId}/quote | Customer | Instrument state, contract version and latest persisted executable quote or unavailability status. |
| POST /accounts/{accountId}/orders | Owner | Submit order with idempotency key. Return the durable order outcome and any execution or requote reference. |
| GET /accounts/{accountId}/orders/{orderId} | Owner | Read authoritative order state, reason and linked execution or valid requote. |
| GET /accounts/{accountId}/order-requests/{key} | Owner | Look up committed submission outcome using original key and actor scope. Missing receipt may mean the original transaction is in flight. |
| POST /accounts/{accountId}/orders/{orderId}/requote-acceptances | Owner, policy gated | Require requote ID, expected order version and a fresh idempotency key. Revalidate quote and limits. |
| POST /accounts/{accountId}/orders/{orderId}/cancellations and /amendments | Owner, Later | Require expected order version. Race against trigger under the same order lock. |
| GET /accounts/{accountId}/orders, /executions, /positions, /transactions | Owner | Cursor-paginated history and positions. Separate open and closed position filters. |
| POST /accounts/{accountId}/positions/{positionId}/protections | Owner, Later | Create or replace approved protective instructions with expected version. |
| GET /accounts/{accountId}/statements | Owner, Later | Dated statement metadata and authorized download access. |
| POST and GET /accounts/{accountId}/deposits or /withdrawals | Owner, Later | Create or list operations. Creation returns operation ID and status. |
| POST /transfers | Owner, Later | Request an eligible transfer using source, destination, amount and currency. |
| POST /support/cases | Customer, Later | Create restricted support case and return reference. |
| GET /admin/customers, /accounts, /orders, /exposure, /dealing-pnl, /journals, /reconciliations, /audit-events | Scoped staff | Filtered reads from authoritative records or labeled projections with freshness metadata. |
| POST /admin/accounts/{accountId}/demo-funding | Authorized staff | Request approved virtual funding. Return committed posting, or explicit pending status with an operation lookup. |
| POST /admin/accounts/{accountId}/restrictions | Scoped staff, policy gated | Request reasoned change with expected version. Effective only after engine commitment. |
| POST /admin/spread-configurations or /risk-limits, then POST /admin/{collection}/{id}/approvals | Dealing or Risk, Later | Create drafts and authorize activation through separated permissions. The approved policy supplies effective time and scope. |
| POST /webhooks/payments/{provider} | Provider, Later | Verify signature and replay rules, persist inbox event and acknowledge durable receipt. Posting proceeds asynchronously. |

Sign-in and recovery use approved identity provider flows. The staff session uses privileged MFA. POST mutations accept an Idempotency-Key scoped by authenticated principal, operation and target. The original canonical request hash and committed response are persisted with the effect. Identical repeats return the recorded status and body. A changed payload with the same scoped key returns 409. Changing quote or intended action requires a new command key. Receipt retention must cover the approved replay window and preserve uniqueness of irreversible effects beyond it.

## Order contract

Submit instrumentId, type, side, quantity, quoteId and optional targetPositionId. Full close uses the same market order contract with targetPositionId and the approved remaining quantity. A targeted close must not reverse the position. The outcome returns orderId, status, orderVersion, requestedQuoteId, and, as applicable, executionId, usedQuoteId, executedPrice, executedQuantity, reasonCode or requoteId, quote and expiry. Quote responses expose quoteId, instrumentId, pricing timestamp, validity, bid, ask and demo mode. Vendor fields are restricted by data rights.

201 records the order and its committed outcome, which may be FILLED, REJECTED or REQUOTE_REQUIRED. Later pending orders may return PENDING. Protocol errors use 400 for malformed requests, 401/403 for identity or permission failures, 404 for unavailable or concealed resources, 409 for version or key conflicts, 429 for throttling and 503 for unavailable processing. A transport timeout or uncertain 5xx does not establish order outcome. Resolve by scoped lookup and retry with the same key. Never retry with a fresh key solely due to timeout.

## Streams and internal contracts

Authenticate /v1/stream with a short-lived session-bound connection mechanism. Authorize subscriptions to market instruments and private account channels separately. A private snapshot includes an accountVersion taken with its data. Subscribe from that version, replay retained committed deltas in aggregate order, then switch to live delivery without a gap. Deduplicate repeats, and send resync_required when the cursor is missing or outside retention. Market streams use quote IDs and sequence metadata, may coalesce updates and signal gaps or staleness. A subscription never supplies authoritative command outcomes.

Internal synchronous endpoints carry versioned order, funding and control commands and matching lookup operations. Use bounded timeouts and original idempotency keys. Events such as QuotePublished, OrderUpdated, AccountUpdated, JournalPosted and ReconciliationBreakDetected carry eventId, schemaVersion, aggregateId, aggregateVersion, correlationId and occurredAt. Partition consumer ordering by aggregate, handle gaps explicitly, and persist consumer deduplication with effects. Keep identity documents, payment credentials and sensitive staff notes out of event payloads.
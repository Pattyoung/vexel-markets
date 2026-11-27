# Trading rules

**Status** Confirmed execution invariants and proposed lifecycle design. The [decision register](open-decisions.md), especially B02–B08, supplies the approval gates. This document contains no default spreads, leverage, threshold or execution tolerances.

The [trading product scope](TRADING_PRODUCT_SCOPE.md) defines the lot-based terminal and the multi-asset catalog target.

## From external observation to executable quote

External vendor prices are reference inputs. Normalize symbol and units, retain source and receive timestamps, and validate format, ordering, feed epoch and session according to approved rules. Broker quotes are durable executable bid and ask generated with approved contract and spread versions. Retain the mark or source observations and all policy versions needed to reproduce each quote. For the demo, use sourced replay with original source times and recorded replay clock metadata. Translate freshness into the approved replay clock domain while preserving original timestamps. Isolate synthetic fixtures from executable demo data.

Validate scope, age, feed state, tick alignment and the active configuration at pricing and execution. A quote is executable only while its validity and approved policy allow it. Disable execution when required data or policy is unavailable. Feed gaps, recovery, source failover, price changes, session closure and treatment of outstanding quotes at policy activation require explicit approval.

## Order and execution lifecycle

Orders use a versioned state machine. A market submission can commit FILLED, REJECTED or REQUOTE_REQUIRED. A requote acceptance can fill after revalidation, or resolve under the approved expiry or quote-change policy. A requote has one order, replacement quote, prevailing order version and expiry. It requires explicit acceptance and can be consumed once. Terminal outcomes are immutable in order history. For later pending orders, add PENDING, CANCELLED and EXPIRED plus guarded trigger and amendment events. Later partial execution, if approved, uses distinct fill sequences and a cumulative filled quantity bounded by the order.

1. Authenticate the initiating actor, validate ownership, normalize the command, and reserve or read its idempotency receipt inside the transaction.
2. Lock the affected account and risk scopes, then the applicable order and position records. Verify account state, instrument and session, quantity and applicable quote and policy versions.
3. Determine the eligible bid for a sell or ask for a buy under the approved executable price policy. Apply the approved reject or requote behavior if the referenced quote is unusable. Evaluate margin, reservations and broker exposure against current locked state before accepting any fill.
4. On fill, commit the used quote ID, executed price, quantity, actor, risk decision and effective versions. Commit position allocation, the equal-and-opposite broker-side quantity, associated accounting, risk state, audit and outbox with the execution. A rejected or requoted order creates no fill or execution ledger posting.
5. On timeout, look up the original outcome or replay the same key. On rollback, no successful response or event can be emitted.

Positions and fills use the approved allocation, cost basis, fee and valuation policies. An explicit close ties to the position, rechecks remaining quantity and preserves its history. MVP opens and fully closes; it requires policy approval for how multiple simultaneous positions behave. The dealing book records broker-side exposure for every committed fill. No external execution or hedging mechanism exists.

## Rules requiring approval

| Area | Required decisions |
| --- | --- |
| Instrument and clock | Approved symbol, contract size, price tick, lot step, trade session and holiday behavior, and replay clock rules |
| Quotes | Source selection, freshness, spread method, tick rounding, fallbacks, scope precedence and policy activation |
| Instant execution | Quote tolerance, permitted rejections and requotes, expiry, slippage behavior, size and fill constraints |
| Pending and protective orders | Order types, trigger side and quote, time-in-force, gaps, expiry and cancellation races, linked stop-loss and take-profit behavior |
| Positions and valuation | Netting or separate position recording within the internal system, allocation, closing size, marking, conversion and fee timing |
| Risk | Approved pre-trade rules, exposure, margin, adverse-market behavior and any internal stop-out procedure |

Verify deterministic replay, stale and missing quote handling, opposite-side fills, version changes, quote-to-fill traceability, duplicate submissions, concurrent closes and rollback. Later verify trigger/cancel races, restart recovery and protection expiry. See [risk design](RISK_MANAGEMENT.md) and [API outcomes](API_DOCUMENTATION.md).
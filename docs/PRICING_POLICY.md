# Demo market data and broker pricing

This implementation supports a local, single-writer sourced replay. The adapter and pricing module run inside the NestJS demo API and persist to PostgreSQL. No vendor, instrument mapping, or numeric pricing policy is enabled by default. Review the outstanding source, rights, and pricing decisions before loading data for a user-facing demo. See [trading rules](TRADING_RULES.md) and the [decision register](open-decisions.md).

## Supply a sourced replay

Set DEMO_REPLAY_FILE to an absolute path outside version control. Its JSON object has a source string identifying the authorized source and a quotes array. Each observation has symbol, bid, ask and sourceAt. Bid and ask are positive decimal strings in quote currency per underlying unit. sourceAt uses UTC ISO 8601 with milliseconds. Use source order, with strictly increasing original timestamps per symbol. The adapter preserves the object and source timestamp, fingerprints the file, and maps original elapsed time onto the local replay clock at 1×. No extrapolation, interpolation, synthetic ticks, live vendor calls, or automatic restart at end of file occur. Use only replay data with appropriate permission. Synthetic test vectors exist in the test suite.

## Configure and approve

A catalog staff account proposes a policy for an instrument using its internal UUID. An operations staff account approves it after the applicable Dealing and Risk review. The approval reason should reference that decision. Each activated policy is an immutable version with one provider-symbol mapping. A provider symbol can map to only one active instrument. Activating a policy invalidates the previous quote and resets validation. Listing an instrument controls quote visibility. Listing grants no permission to execute an order.

| Parameter | Meaning |
| --- | --- |
| providerSymbol | Exact case-sensitive symbol in the source file |
| tick | Approved price tick as a positive decimal |
| spreadTicks | Approved total broker spread in ticks |
| maxAgeMs | Maximum age for an accepted observation or quote |
| futureSkewMs | Tolerance for replay-clock skew |
| maxMoveBps | Maximum relative midpoint move from the previous validated observation, in basis points |
| recoveryTicks | Number of consecutive validated observations before publishing |

The available policy method uses a fixed total spread in ticks. The engine calculates the reference midpoint from the supplied bid and ask, subtracts half the configured spread, rounds the resulting bid down to the price tick and adds the full approved spread to obtain the ask. This intentionally defines how odd tick widths are aligned. Arithmetic uses fixed-point integers with ten decimal places before exact PostgreSQL numeric persistence. Confirm that this method and rounding are approved when activating a policy.

## Publishing and fail-closed behavior

Invalid bid/ask, crossed prices, invalid or non-increasing source timestamps, stale data, and abnormal price movements suppress market availability and record the transition. An abnormal move is checked against the last validated midpoint, retained through disconnection. Recovery requires consecutive valid fresh observations. A new policy resets the comparison anchor and restarts recovery. Disconnection and replay exhaustion invalidate the head. The API also checks expiry against PostgreSQL time at read time so expired quotes are hidden even if monitoring is delayed. A policy may be active while the instrument is unavailable.

Reference observations, broker quotes, policy definitions, approvals and incidents are immutable. Admin monitoring includes per-instrument status, the active policy and recent incidents. The monitor WebSocket emits changes for staff so operators can detect disconnects and recovery without refreshing. Alerts are in-app stream events. External notification delivery belongs to a later integration.

There is no trading execution endpoint. The future execution service must call the transaction-scoped lockUsableQuote guard, retain the instrument and head locks through commit, check expiry at decision time and enforce the remaining approved execution rules. A stream or history result is insufficient authority for a fill.

## API

All routes are under /v1 and use a demo bearer session. Staff roles are explained in the [demo backend guide](DEMO_BACKEND.md).

| Method | Path | Roles and behavior |
| --- | --- | --- |
| POST | /admin/market/instruments/:id/policies | Catalog proposes policy with all parameters above |
| POST | /admin/market/policies/:id/approval | Operations approves with reason |
| GET | /market/snapshot | Customer and eligible staff read listed instrument availability and usable current quotes |
| GET | /market/:id/history | Catalog, operations and auditor read the latest 100 broker quotes |
| GET | /admin/market | Catalog, operations and auditor read active heads and latest 100 incidents |
| GET | /admin/market/quotes/:id | Catalog, operations and auditor retrieve quote provenance and original source observation |
| WebSocket | /market/stream | First message contains token and channel. Use channel quotes for price snapshots or monitor for staff alerts. |

Browser WebSocket origins are configurable with MARKET_WS_ORIGINS. Local terminal origins are allowed by default. Send the bearer token in the first message rather than as part of the URL. The server checks session and role before each update and closes unauthorized streams. Stream messages are snapshots, not guaranteed delivery of each tick. Reconnect obtains fresh state.

Run the API unit and integration suites from the [demo backend guide](DEMO_BACKEND.md). Approve actual replay input and settings before use.

Migration 016 supports an optional approved maxSpreadTicks on the existing versioned pricing proposal. With a cap, executable width follows the reference spread rounded up to the instrument tick, bounded by spreadTicks and maxSpreadTicks. Existing policies retain fixed width. Source quotes and approval references remain linked to every executable quote.

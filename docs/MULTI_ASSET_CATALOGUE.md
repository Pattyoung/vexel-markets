# Multi-asset catalogue and market data

Migration 020 adds 32 discovery entries across eight categories. They identify real-world underlyings and carry no approved contract, provider mapping, market price, or execution entitlement. The terminal searches symbols, names, and underlyings and keeps a watchlist for the page session.

GET /v1/live/instruments returns customer-visible information. GET /v1/live/operations/catalogue is an audited staff read of active specification and policy versions. Changes use the existing proposal, review and activation records.

Approved specifications can set marketWindows with offset-qualified opens and closes inside the existing session interval. Exclude holidays and special closures when approving the calendar. An empty calendar closes the instrument. Optional orderTypes and minimumStopDistance govern new instructions.

The writer and reconciliation support linear and tick-value P&L. The configured price multiplier must exactly satisfy priceMultiplier × tick = tickValue. Percentage-notional fees and annual entry-notional financing are unavailable for tick contracts. Historical quote checks reconstruct the stored spread and check the entitlement and execution-time session.

## Provider coverage

- Kraken remains the deployed spot adapter. Its WebSocket book channel provides snapshots and incremental updates. Reconnection obtains a fresh snapshot. The instruments channel enumerates pairs and pair parameters. [Book](https://docs.kraken.com/exchange/api-reference/spot-websocket-v2/book) [Instruments](https://docs.kraken.com/exchange/api-reference/spot-websocket-v2/instrument)
- OANDA v20 has a new read-only account pricing adapter. The stream provides a starting snapshot and sampled top-of-book updates. Account configuration determines available FX, metals and CFD coverage. The adapter has duplicate and out-of-order handling and was verified against a local transport. No provider account was contacted. [Pricing API](https://developer.oanda.com/rest-live-v20/pricing-ep/) [Development guide](https://developer.oanda.com/rest-live-v20/development-guide/)
- Binance Spot publishes public market streams and documented snapshot and delta recovery. No feed was enabled. [Binance market streams](https://developers.binance.com/en/docs/catalog/core-trading-spot-trading/api/ws-streams/~)
- Alpha Vantage documents premium real-time US bid/ask and intraday FX access and directs commercial users to sales. No licensed source for broker execution was verified. [API documentation](https://www.alphavantage.co/documentation/) [Terms](https://www.alphavantage.co/terms_of_service/)

The reference worker supports provider factories independent of the broker pricing engine. It opens streams only for effective approved symbol mappings. Upstream connection, internal usage, display, indicative pricing, and commercial execution permissions are separate. OANDA is disabled by default. Configure its credentials in the reference worker only after approved terms have been recorded.

Staging Operations and Dealing can inspect effective reference permissions and connection status in the policy workspace. Provider mappings, connecting, history retention, and permission authoring still follow existing independently approved deployment controls. This milestone grants no additional source rights.

History charts aggregate validated bid observations only when a separately approved history grant covers collection and display. The API reports historical_reference provenance and unobserved buckets, and does not fill those gaps. Permission withdrawal blocks chart display. Existing provider-event logs remain operational evidence. No historical vendor import or correction workflow was activated.

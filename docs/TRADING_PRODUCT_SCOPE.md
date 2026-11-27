# Trading product scope

The terminal takes workflow cues from Exness and MetaTrader 5. Vexel retains its own visual identity and custom web terminal. Use a grouped market watch, bid/ask quotes, a buy/sell ticket, market and pending order views, volume in lots, integrated stop-loss (SL) and take-profit (TP) tools, and positions and history below the chart. The pure B-book model, instant internal execution and broker-retained exposure continue to apply.

## Multi-asset catalog

The product target is instrument coverage comparable to Exness across forex, metals, energies, indices, individual stocks and cryptocurrencies. These are target CFD categories. The exact symbol inventory must be reconciled against the Exness entity or region selected as the benchmark, then independently approved for Vexel by Product, Dealing, Risk, Legal and Compliance. Availability can vary by entity, account and market. Vexel sets its own contract terms and obtains its own market-data rights. [Exness MT5 instrument coverage](https://www.exness.com/metatrader-5/)

The first executable demo still uses one approved instrument. Wider coverage is a catalog and onboarding program, with versioned specifications and approval per symbol. Maintain asset class, symbol aliases, reference feed mapping, price tick, display precision, lot denominator and step, minimum and maximum lots, units per lot, contract multiplier where applicable, profit and margin currencies, P&L method, and session calendar. Add approval checks for product-specific events such as expiry or corporate actions where applicable.

## Lots and protective-level calculator

Volume is entered and shown in decimal lots. For each instrument, convert lots to quantity using the versioned units per lot, validate the lot step and limits, and retain both quantities and the specification version for audit. Use decimal or fixed-point math.

The ticket should support SL and TP entry by exact price and, where defined for an instrument, distance in ticks or pips. Show the resulting price, distance and estimated account-currency gain or loss when approved calculation inputs are available. Buy and sell directions reverse the price offset. For a linear contract, the proposed gross preview is signed price movement × lots × contract units per lot, with any additional instrument multiplier applied only if the specification requires it. Convert from the profit currency with an approved rate and show fees separately or label the estimate gross. Other contract calculation methods require their own approved rules. A risk-budget-to-lots calculator can be added after the sizing and rounding policies are approved.

The reference price for preview, trigger bid or ask, minimum distance, tick alignment, order amendment, gaps, slippage and paired-order cancellation all require approval. A preview does not attach protection to an order. A protective order is active only after the engine confirms it. Estimated levels and P&L do not guarantee a fill price.

## Decisions to close

| Decision | Owner |
| --- | --- |
| Exness benchmark entity or region and Vexel's initial symbol list | Product, Dealing, Legal and Compliance |
| Contract specifications, volume increments and conversion for each symbol | Dealing, Risk and Finance |
| SL/TP entry modes, trigger sides, distances, rounding and gap behavior | Product, Dealing and Risk |
| Profit, margin and account-currency conversion methods by contract | Risk and Finance |
| Vendor rights, jurisdiction eligibility, listing controls and support for instrument events | Legal, Compliance and Engineering |

See the [PRD](PRD.md), [trading rules](TRADING_RULES.md) and [decision register](open-decisions.md).

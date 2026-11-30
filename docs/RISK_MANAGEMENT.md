# Risk management

**Status** Proposed control design. Risk, Dealing and Finance must approve metrics, scopes, limits, leverage, margin, stop-out, restrictions and adverse-market treatment under [B06–B08](open-decisions.md). No numeric trading parameters are defined here.

## Internal exposure

Each customer fill produces an equal-and-opposite broker quantity in the internal dealing book. The engine maintains broker-side inventory per approved scope and derives exposure metrics from that book, including separate long, short, gross and net views where the approved aggregation supports them. Normalizing across instruments or currencies requires approved conversion marks and units. Retain mark references, timestamps, coverage and valuation policy versions. Separate realized and unrealized dealing P&L and reconcile to the applicable accounting treatment. A low net position alone cannot establish low gross or concentration risk.

The local [dealing book](DEALING_BOOK.md) projects signed lots and preserves allocation evidence for independent reconciliation.

## Authoritative controls

| Control | Evaluation and evidence |
| --- | --- |
| Account eligibility | Check active trade permission, restrictions, customer/account scope and effective control version. |
| Instrument and quote availability | Check contract, feed epoch, quote status and marking inputs, with explicit stale and unknown states. |
| Margin and available resources | Use committed account state, current positions, approved marks, applicable fund reservations and the proposed order impact. Express equity, used margin, free margin and deficits with currency, valuation time and policy version. |
| Exposure limits | Evaluate proposed post-fill exposure together with any contingent reservations the approved policy includes. Record affected scope and utilization before and after. Missing applicable policies block execution. |
| Concurrency | Serialize contested account and exposure decisions with the same transaction that changes the booked quantities. Lock shared scopes deterministically and retry aborted transactions using the original key. Cached dashboards do not authorize trades. |
| Policy administration | Record draft, approval, effective scope and time. Validate overlapping scope rules. Require scoped permissions and evidence for approvals and emergency changes. |
| Decision audit | Retain effective limit and valuation versions, inputs required to reproduce the decision, result and reason. Expose a safe rejection reason to the customer. |

Monitor updates from committed trades, marks, funding and policy changes. Show exposure freshness, current use, exceptions and reconciliation gaps. Approve alert thresholds, ownership and escalation and record acknowledgements. For unavailable marks or unreliable state, prevent execution where prerequisites fail and keep the impairment visible. Approve separately whether and how risk-reducing activity is permitted under restrictions or outages.

## Adverse scenarios and operator actions

Exercise feed gaps, rapid moves, concentrated directional exposure, simultaneous orders, payment reversals and inability to value positions. Any emergency trade restriction must define scope, approval, activation, release, and effect on current positions and pending orders. An approved internal liquidation workflow would require trigger, priority, quantity, quote and retry policies, and explicit handling when execution is unavailable. Every liquidation executes internally using the same quote and audit guarantees. The broker retains exposure throughout. There is no hedge or external routing response.

## Demo exit evidence

Reproduce exposure from committed dealing entries. Test concurrent orders near an approved limit, insufficient funds, stale marks, risk-state rollback, restart and control changes racing with orders. Demonstrate that denied activity creates no fill or trade posting, expected restrictions take effect only after commit, and valuation warnings survive reconnect. Verify adverse market and reconciliation scenarios using [trading rules](TRADING_RULES.md) and [ledger evidence](FINANCIAL_LEDGER.md).
## Demo risk calculation and monitoring slice

The customer risk endpoint at GET /v1/accounts/:id/risk reads the owned account's committed ledger balance. The restricted GET /v1/admin/risk endpoint reads the [dealing book](DEALING_BOOK.md), with optional instrumentId and customerId filters. Reports are labeled demo. Valuation, stress and restriction execution remain unavailable until approved sources and policies are connected.

The calculation layer consumes a consistent, reconciled portfolio plus approved-policy evidence, cutoff, currency and freshness. The caller supplies valued position facts, realized ledger facts, required margin for the proposed order, adjustments and reservations. The layer does not derive marks, margin rates, contract multipliers, fees or conversions. It uses exact fixed-point arithmetic at ten decimal places. Ratios preserve a numerator and denominator before display rounding. Use one currency per valuation and one reporting cutoff. Match sources and aggregation rules before valuing. The source adapters and approval registry are still pending.

- Customer equity is balance plus floating P&L and approved adjustments. Free margin deducts used margin and reserves. Margin level reports equity divided by used margin and is undefined at zero used margin.
- Broker reporting groups lot exposure by instrument and contract version. It shows concentration as gross notional share and capital-relative exposure as aggregate gross notional divided by available approved capital. Positive customer P&L concentration uses customer totals over the same window.
- Stress scenarios use supplied shocked values for the same portfolio. A scenario reports change in broker floating P&L and shocked gross notional. It creates no orders and changes no prices.
- The evaluator accepts versioned scoped warning and breach rules for the requested control metrics. It compares decimal quantities or ratios exactly and returns decisions and alert data. A restriction result is an instruction for the authoritative transaction, with no side effects in this slice.
- Stale, unavailable and unvalidated gap inputs block pre-trade assessment and withhold mark-dependent results. Historical realized facts can remain available. Missing policy or scope values block assessment.

To activate controls, approve B06–B09, bind policy and current facts under scoped database locks, and commit the decision, alerts and approved restriction action with the relevant order transaction. Approve warning delivery, deduplication, liquidation and recovery separately. The current backend continues rejecting orders pending execution approvals.

## Isolated staging margin bands

Migration 021 enables explicit tiered_lots_v1 policies with scope position. The bands charge a marginal initial and maintenance amount per lot in the specified margin currency. Configure ascending boundaries and finish with an unbounded band. The existing fixed policy remains supported. Governed FX converts margin as a funding requirement at the approved debit-side rate. The writer preserves opening versions, cutoff, and FX evidence. Partial closes recompute the remaining position using that pinned opening policy. Pending orders reserve the approved amount and use fresh evidence again at activation. Maintenance breaches can trigger a close only under a separately approved maintenanceStopOut setting. Account-wide exposure tiers, leverage override precedence, and concentration limits are unresolved.

Migration 023 adds account_notional_v1 overlays on the existing staging approval workflow. Every covered contract needs an explicit portfolioNotionalMultiplier and quoteCurrency. Verified executable bid/ask marks and governed FX normalize open and pending notionals to the account currency. Per-instrument position and reservation requirements remain mandatory. Admission and displayed availability take the stricter aggregate margin result. A retired or expired overlay blocks additional exposure until replaced. The stored order snapshot supports independent recalculation from versioned rules, quotes and FX observations. That check verifies the recorded calculation inputs and does not replay the complete historical membership of the account.

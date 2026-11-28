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
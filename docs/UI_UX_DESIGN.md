# Vexel Markets UI and UX design

**Status** Design review prototype  
**Review artifact** [Open the four-application prototype](UI_UX_PROTOTYPE.html) in a browser. Use the top navigation to switch applications or share a screen using its URL fragment. The prototype uses synthetic identities, prices and financial records. It stores no customer input and connects to no services. The implemented Next.js demo workspaces and test commands are described in the [repository README](../README.md). The repository uses this design document as the UI guidelines.

## Design direction

The public site explains the brokerage and offers a demo entry point. The client portal organizes account and service tasks. The dark trading terminal prioritizes quote, decision and outcome. Staff screens emphasize provenance, effective controls and permissions. See the [PRD](PRD.md), [system architecture](SYSTEM_ARCHITECTURE.md) and [repository rules](../AGENTS.md).

The public site groups Markets, Accounts and Company navigation, with distinct sign-in and demo entry actions. The sign-in and registration screens pair a focused form with an illustrative terminal preview. The public information hierarchy draws on the [Exness public website](https://www.exness.com/). Vexel uses its own forest-green palette, layouts and copy.

## Navigation and screen inventory

| Application | Destinations |
| --- | --- |
| Public website | Home, About, Trading instruments, Account types, Trading conditions, Spreads and commissions, Deposits and withdrawals, Legal documents, Contact, Registration, Login |
| Client portal | Dashboard, Trading accounts, Account overview, Deposits, Withdrawals, Transfers, Transaction history, Verification, Profile, Security, Support |
| Trading terminal | Order review, Open positions, Closed trades, Trade history. Persistent panels contain account metrics, Market watch, Chart and Order ticket. |
| Admin dashboard | Overview, Customers, Accounts, Verification, Deposits and withdrawals, Trading activity, Orders, Positions, Pricing, Spreads, Market data, Internal dealing book, Exposure, Dealing P&L, Risk, Reports, Audit logs, Staff permissions |

The top switcher is a review control. Production entry points follow separate customer and staff sessions. Public registration and login hand off to identity flows. The portal links to the account-aware terminal. Admin access uses an independently authenticated staff origin.

## Design tokens

| Token | Light | Terminal dark | Usage |
| --- | --- | --- | --- |
| Canvas | #F7F8F6 | #101A1B | Workspace |
| Surface | #FFFFFF | #162425 | Panels and controls |
| Text | #142620 | #E8F0EC | Labels and values |
| Secondary text | #536661 | #A6B9B3 | Context and timestamps |
| Border | #DCE5DF | #334744 | Divisions |
| Accent | #087655 | #A8E7CD | Navigation and controls |
| Positive | #087955 | #63C7A8 | Gains and buy selection |
| Negative | #A63F52 | #F08C9B | Losses and sell selection |

Use system sans typography and tabular digits for prices, P&L, timestamps and cash. Use 12–13 px for context and 15 px for body text with responsive headings. Use spacing increments of 4, 8, 12, 16, 24 and 32 px. Use 8–9 px control corners and 13 px panels. Pair trading colors with signed values or written direction.

## Reusable components and responsive behavior

| Component | Behavior |
| --- | --- |
| Shell and navigation | Public header navigation, portal and admin grouped sidebar, terminal record tabs. At 720 px and below, sidebar navigation scrolls horizontally. |
| Metric tile and account strip | Keep balance, equity, used margin, free margin and margin level in a stable order. Include currency and quote freshness. Show unavailable values when valuation is undefined or stale. |
| Data table and trace link | Use semantic column headers, explicit states and scope IDs. Narrow screens scroll tables internally. Staff links follow order, quote, execution, dealing evidence and audit references. |
| Forms and status messages | Pair inputs with visible labels, inline validation and review. Use explicit pending, denied, unavailable and unknown outcomes. |
| Quote, chart and ticket | Show bid/ask precision, pair and timeframe controls, candle inspection, moving average and trendline tool. On tablet, the ticket moves below the chart. On narrow screens, panels stack. |
| Policy review | Show proposed, approved, effective and superseded versions. A pending restriction stays distinct from engine-effective state. |

Use keyboard-visible focus, logical order, labeled fields and text alternatives. Production chart accessibility should include keyboard-navigable OHLC data. Review at 360–390 px, 768–1024 px and 1280 px or wider. Include text zoom, screen-reader and contrast checks before sign-off.

## Review flows

1. **Public site** Follow Home → Trading instruments → Trading conditions → Spreads and commissions. Policy and legal screens show items awaiting approval. Preview registration and sign-in with fictional information.
2. **Client portal** Follow Dashboard → Account overview → Transaction history, then Verification and Security. Cash screens illustrate virtual funding and the availability gates for withdrawals and transfers. In an integrated demo, journal evidence determines posted status.
3. **Trading terminal** Switch pairs and timeframes, hover to read OHLC, toggle Moving average and place a trendline with two points or the keyboard control. Enter a quantity and review Buy or Sell. Change the quote state to review stale or unavailable states. Quote fixtures are synthetic and live data is unavailable. Pending orders, stop-loss and take-profit show their approval gates.
4. **Admin dashboard** Follow Orders → Internal dealing book → Exposure → Dealing P&L. Compare quote and execution IDs across order and audit views. The customer long example corresponds to the broker short. Review approval and reconciliation states in Spreads, Risk and Reports.

## Implementation handoff

- Design production order submission around review, processing, committed fill, reason-coded rejection, explicit requote acceptance and expiry, and lookup after unknown outcomes. The prototype demonstrates order review and availability. History contains labeled outcome fixtures.
- Keep vendor reference data separate from executable broker quotes. Preserve data mode, quote time, availability and reconnect behavior. The executable demo will use approved sourced replay for one approved instrument.
- Before implementation, resolve approved pricing, contract terms, order rules, margin formulas, chart source and entitlements, role matrix, disclosures, locale coverage and number formatting.
- Specify loading, empty, stale, restricted and unavailable states for production reads. Wire real actions only after the relevant PRD and architecture approvals.
## Trading terminal walkthrough

The signed-in Exness demo WebTerminal was reviewed at 1440 × 900, 768 × 1024 and 390 × 844 on 27 November 2026. The review covered visible controls and responsive states without confirming an order. Reference observations apply to this WebTerminal session.

| Viewport | Observed | Vexel design direction |
| --- | --- | --- |
| Desktop | Instrument list and favorites, chart and order ticket are accessible in the workspace. The ticket groups market/pending selection, volume in lots and protection controls with individual input modes. | Keep an instrument rail, chart, ticket and positions area together. Add asset-class filters, symbol search and favorites. |
| Tablet | The chart, positions tabs and ticket remained available. A confirmation control showed side and lot size. | Keep the selected instrument and quote visible when switching between chart, ticket and positions. Use a collapsible instrument rail and a dedicated confirmation area. |
| Phone | The chart remains central. With the ticket open, lot volume, protection fields, order information and a cancel action were accessible in the compact view. | Give the chart priority and open the ticket in a dedicated sheet or view. Preserve the order draft across layout changes. Keep the review control reachable above the keyboard and place positions in a separate accessible view. |

The protective-level selector exposed asset-price and pip entry options. Vexel should only offer distance units supported by the selected instrument. Show the resulting price and estimated P&L when the relevant specifications and conversion inputs are available. In confirmation, restate the instrument, side, order type, lots and protection levels. Apply the approved quote and execution policy before presenting an outcome. See the [trading product scope](TRADING_PRODUCT_SCOPE.md).

For implementation, exercise symbol search, decimal-lot entry, SL/TP input mode changes, keyboard focus and cancellation at all three widths. Check that resizing preserves the draft and that narrow layouts keep confirmation separate from chart gestures. Validate touch and virtual-keyboard behavior on physical devices before release.

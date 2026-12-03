# Local testing guide

Run from the repository root in an ordinary user terminal. Use Node.js 22.13 or later in the 22 line and pnpm 11.25.0. The launcher starts its own embedded PostgreSQL 18 on loopback. Docker, Redis, NATS, provider credentials, a wallet and an email relay are unnecessary for this setup.

```powershell
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm local:acceptance
```

Wait for the browser URLs and credentials. The launcher builds the API, applies demo and staging migrations, provisions separate databases with a restricted staging runtime role, bootstraps fictional staff, starts both gateways and their in-process workers, and starts all four Next.js apps. It generates the environment in memory. Keep ports 3100–3103 and 3200 free. Use `localhost` consistently in browser tabs to share the demo cookie across ports.

| Open | What you can test |
| --- | --- |
| [Website](http://localhost:3100) | Public content and site navigation |
| [Demo registration](http://localhost:3100/registration) | Register your own fictional address such as `sam@example.test` with the printed demo invitation. Sign in at [demo login](http://localhost:3100/login). |
| [Client portal](http://localhost:3101) | Create a virtual USD account in the demo. Try [virtual deposits](http://localhost:3101/deposits), [withdrawals](http://localhost:3101/withdrawals) and account history. |
| [Demo terminal](http://localhost:3102) | Inspect the NestJS demo account and quote availability. The launcher supplies no demo replay source. |
| [Staging terminal](http://localhost:3102/live) | Sign in as `taylor@example.test` or `jordan@example.test`, password `Vexel-local-fixture-22!`. Pick the eligible, funded USD account. Trade the explicit test quotes for STAGE-CFD and STAGE-METAL. |
| [Operations](http://localhost:3103) | Demo staff views. Type `otp` in the launcher terminal to print the current verification code. Use `ops@example.test` and `Vexel-local-fixture-22!`. |
| [Policy workspace](http://localhost:3103/staging-policy) | Paste a printed staff access token and select **Load policies**. Use separate author, reviewer, Finance and activator tokens to exercise approval separation. |

The demo and staging identities, positions and balances are distinct. Staging pre-funds one USD account per fictional customer with 1,000 test units. Each customer has a second ineligible account. Discovery listings such as SPX have no executable test quote. Accounts and policies expire approximately one hour after startup. Fresh test quotes are republished while the stack runs. Use **0.1 lots** for an initial market-order exercise. Commission and margin are recorded by the backend. The test instruments and pricing options convey no commercial permission.

To exercise staging registration, select **Register** on the terminal with another fictional address. Type `challenge` in the launcher to read the last captured local mail token, then select the verification action in the same browser. Newly registered staging identities can sign in. Use a seeded identity for trading because registration does not grant account eligibility or funds.

From the launcher terminal, type `higher` or `lower` to issue changed test marks, `stale` to publish expired marks and stop refresh, or `quotes` to restore fresh baseline marks. Use those controls to exercise price movement, pending orders and protection. Type `quit` to stop the services and dispose of the database. Launch again for new fixtures. A browser reload keeps persisted records for the current run. No local registration or trading test writes to a production data store.

## Two quick acceptance exercises

- **Trade and close.** In the eligible staging account, buy 0.2 lots of STAGE-CFD. Check the fill, margin and opening commission in the account views. Open **Close position**, enter 0.1 lots, and confirm the partial close. Close the remainder and check the final execution and transaction history. If the price changes while the ticket is pinned, review the displayed requote before acting.
- **Approve a test policy.** Open the policy workspace with the author token, choose SPX and the risk policy type, and enter an effective window covering the current UTC time. Use fixture terms `{"marginPerLot":"100","maxAccountLots":"5","maxGrossLots":"10"}` and give a reason. Load the workspace with the reviewer, Finance and activator tokens in that order to record each distinct decision. An approved risk policy alone leaves discovery listings untradeable.

## Automated verification

```powershell
pnpm exec playwright install chromium
pnpm local:check
pnpm build
pnpm test
pnpm --filter @vexel/api test
pnpm --filter @vexel/api test:integration
pnpm test:e2e:local
```

Run the browser suites with the interactive stack stopped so the test runner can own its ports. The local browser runner always creates its own PostgreSQL cluster. The database integration runner provisions its own database when `TEST_DATABASE_URL` is unset, including restart and cold-copy checks. The integrated Anvil scenario also needs the Anvil executable. Set `VEXEL_ANVIL_EXECUTABLE` to its absolute path before running the database suite. CI uses Foundry 1.7.1. The interactive launcher leaves native blockchain operations unconfigured. Use the disposable Anvil suite to test chain transfers and mandatory approval.

On Windows, run PostgreSQL from a normal terminal if a restricted launcher reports `uv_os_get_passwd`. If a port is busy, stop the process that owns it before launching. You can set `PLAYWRIGHT_CHANNEL=msedge` in the process environment to use installed Microsoft Edge. See [Acceptance tests](PLATFORM_ACCEPTANCE_TESTS.md) and [Readiness report](PLATFORM_READINESS_REPORT.md) for evidence and gaps.

The client portal home and account overview link to staging in a new tab. Demo authentication stays in the portal; any open staging tab retains its own session. A new staging tab signs in independently. Deployments can configure the staging link with NEXT_PUBLIC_STAGING_TERMINAL_URL at build time.

## Customer portal and manual verification

The portal dashboard reads the selected demo account's ledger balance, portfolio valuation, positions, order decisions, active pending instructions and virtual transaction history from the API. Unavailable valuation fields remain unavailable. The account currency selector lists USD and additional currencies with effective registry entries. Account type and leverage remain controlled by existing server policy.

For a local identity review, open the portal's Verification page and use a fictional PDF up to 256 KiB. Operations can download the test attachment and record an approval, rejection or request for additional information on the staff Verification page. Decisions and document access are audited. Keep real identity documents out of this environment. Registration, sign-in, account creation, deposits and trading are available without a manual identity review. Virtual demo withdrawals require staff-reviewed identity approval. Native crypto withdrawals also require distinct manual Operations approval of the exact transaction, and recheck identity before signing and broadcast. The virtual cash path issues no transaction to a signer or blockchain. The standalone staging identity database is separate.

A password change requires the current password and revokes all demo sessions. Demo email verification and customer MFA enrollment remain unavailable. Staging uses its existing independent identity system.

## Staging customer workspace

With the acceptance launcher running, choose **View staging accounts** from the demo portal or open http://localhost:3101/staging. Sign in with the staging identity. The portal loads the account owned by that customer and displays the same backend valuation and records used by the isolated terminal. **Trade this staging account** passes the account identifier to the terminal. The terminal rechecks that identifier against the authenticated account list and the API still verifies ownership before execution. Return to the staging portal to refresh the account after a fill.

The development bridge uses host-only HttpOnly cookies scoped to the staging API path on the trusted local acceptance stack. Use localhost for both apps. The bridge requires an isolated gateway identity, allows only named routes and checks exact origin on writes. It is disabled in production builds. Refresh tokens stay server-side, and the terminal uses the existing access token and rotation API. Separate hosts or a production ingress require independently approved identity and session architecture. Expired portal sessions can require signing in again.

Use the staging portal to verify email, request password reset, enroll TOTP and list or revoke staging sessions. MFA confirmation revokes existing sessions. The launcher captures fictional verification messages. Use an unused recovery code to replace a lost authenticator. The launcher provisions eligible trading fixtures and approved offers for self-service account creation. Native crypto remains in the separate local demo funding path.

Manual identity attachments are fixture PDFs only. Staff access uses the authenticated, audited demo endpoint with no public document URLs and no caching. Malware quarantine and scanning, encrypted production document storage, retention and deletion policy and secure production delivery remain release dependencies. Never upload real identity documents to the local stack.

### Account products, MFA recovery and local document quarantine

Staging account setup requires an effective account product and instrument risk policy. Product proposals use the existing policy author, technical reviewer, Finance reviewer and activator workflow. The product terms accept accountType, legalEntity, currencies, leverages, minimumLeverage, maximumLeverage, maximumAccounts and exact approved customerIds. Existing fixed-margin products retain their reviewed instrument leverage constraint. New opt-in products follow the notional rules below. A newly created account has an approved accounting chart and zero balance, with trading blocked until Compliance records an expiring eligibility review. Account deactivation requires zero balance and no open trading or unposted financing obligations. The original configuration remains in the audit history.

Staging MFA setup displays ten recovery codes once. Recovery requires the existing password, one unused code and a code from a replacement authenticator. Completing recovery revokes every existing session and replaces the prior code set. Customers can regenerate codes with the current password and a fresh TOTP. Operations can inspect MFA activity from the staging policy workspace. Without a recovery code and an authenticator there is no staff override.

Local identity uploads use private PostgreSQL fixture storage and an append-only scan history. The acceptance launcher enables the fixture scanner and a disposable seven-day retention setting. The scanner accepts only the synthetic fixture format used by automated tests. It is not a malware scanner. Missing scanner configuration keeps the document quarantined and inaccessible. Operations can delete expired new fixture payloads while retaining decision and audit history. Legacy unscanned attachments cannot be downloaded through the review endpoint. Production object storage, quarantine workers, malware scanning, document retention policy and controlled legacy-data disposal require separate approval and deployment.

### Product margin, fees and jurisdiction

The acceptance launcher authorizes two fictional USD products via the staging policy workflow. The forex-training offer covers STAGE-CFD and STAGE-METAL at 1:5 and 1:10, with a USD 100 minimum booked balance for new exposure. The metals-training offer covers STAGE-METAL at 1:10 and 1:20. The products are customer-scoped to the launcher identities and are created in a disposable fixture database. An isolated Compliance reviewer approves each new account separately. Account creation starts the account at zero.

An approved product can opt into notional_v1 on a linear contract with an explicit quote currency. The calculation converts signed quote-currency notional with governed FX, divides by the pinned leverage and rounds margin upward to the account precision. Initial and maintenance margin each retain their corresponding instrument floor. The maintenance fraction belongs to the approved product. A pending order reserves against the highest of the quote ask and its configured trigger or limit. Actual execution rechecks current requirements. Existing positions and partial closes retain the opening price, risk version, FX cutoff and immutable product configuration. A stricter, suspended or retired product restricts new exposure. Authorized activators can resume a suspended effective product. Replacements require a new approved version. It does not silently re-margin or close existing positions.

Products may require a current Compliance classification and an associated leverage cap. The product version defines the requirement. No classification, or an expired or mismatching classification, denies the scoped product. Unscoped fixture offers still require an explicit approved customer allowlist. Classification and account eligibility are separate audited actions. Asset class narrows the approved instrument scope. No universal country rules, funding controls or production offers are provisioned.

Multi-instrument proposals list each instrument ID, its leverage cap and permitted order types. Each included asset class requires a product cap. The existing proposal instrument must appear in the list. Activation checks each member's approved linear specification, matching staging price entitlement, instant execution rules and reservation-capable risk policy. Account leverage must satisfy all applicable product, asset-class, instrument and configured jurisdiction caps. Each instrument supplies its own session, financing and margin floor.

Products that explicitly approve `leverageChanges: "new_exposure_v1"` allow requests on eligible accounts. Customers can request or cancel in the staging portal. Finance reviews and approves or rejects in Operations. Requests expire after 24 hours. Approval rechecks current policy and reconciled equity and margin, and requires cancellation of working opening instructions. Existing positions keep the leverage and margin evidence from opening. New positions and reservations use the approved leverage as of their calculation cutoff.

Approved product commissions support per-lot, fixed and linear notional percentage schedules. Percentage schedules use quote currency. A foreign-currency fee requires the instrument's approved FX path and fresh evidence. A product can opt into `deferredCommission: "receivable_v1"` on an instrument with deferred functional commission enabled. Recognition and settlement reuse the FX subledger. Broker-side settlement leaves customer cash unchanged.

An approved product can define `minimumInitialDeposit` as a threshold for every offered account currency. Staging sums matched opening-funding journals and their immutable fixture funding evidence. The portal shows booked qualifying funds and the threshold. The writer and opening pending instructions enforce the threshold at admission. `minimumBalance` checks current booked account cash separately. Cross-currency deposit threshold conversion, ongoing balance maintenance rules and jurisdiction-scoped crypto eligibility remain open.

Tick-value specifications qualify for product margin only when explicitly approved with `productMarginBasis: "quote_tick_notional_v1"`. Quote-currency notional is price times lots times tick value divided by tick size. The multiplier must match the approved tick size and value. The result uses existing governed FX, leverage, upward rounding and instrument initial and maintenance floors. Opening margin evidence records the tick basis and continues to apply to partial closes.

Products can explicitly configure `maintenanceBalance` with an `effect` of `warn` or `restrict_opening`, an `account` map of account currencies to decimal thresholds, and optional `assetClasses` and `instruments` maps using the same currency threshold format. The highest applicable threshold wins. The balance is booked customer cash after posted funding, withdrawals, trading P&L, financing and fees. Pending funding and unrealized P&L are excluded. Opening admission records the assessment under the account lock. Closing or cancelling remains available. A booked balance recovery clears the restriction at the next check. This policy does not trigger stop-out.

Products can add `concentration` with decimal `maxGross` and `maxNet` limits in account currency. Optional `instruments` and `assetClasses` map identifiers to gross limits. Optional `groups` lists explicit instrument UUIDs and a `maxGross` for each named group. These limits apply in addition to mandatory account risk. Valuation uses executable marks, the opening contract specification, and governed FX. Pending exposure uses the greater of the executable mark and any trigger or limit. Admission checks run with the existing account lock, and committed decisions retain the policy, marks and conversion evidence. Closes and cancellations bypass concentration restrictions.

The local native withdrawal workflow requires two staff identities. The staff member who approved identity verification cannot approve the customer's native withdrawal transaction.

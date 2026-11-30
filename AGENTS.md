# Repository instructions

## Scope and authority

Vexel Markets targets a production-capable international CFD brokerage. The current runtime remains demo-only. Vexel is the sole counterparty to every accepted order. Use approved external reference data and internally generated executable quotes with versioned variable spreads. Use internal instant execution. Follow the approved requote or rejection policy when the requested price is unavailable. Hedging and external order routing are prohibited across all environments and administrative paths.

Read the architecture, [production brokerage roadmap](docs/PRODUCTION_BROKERAGE_ROADMAP.md), and [decision register](docs/open-decisions.md) before changing a domain. Preserve working code and prefer additive migrations, versioned contracts and existing services. Justify any replacement or service split. Confirm the applicable Product, Dealing, Risk, Finance, Legal and Compliance decisions before implementing or enabling affected behavior. Do not infer missing limits, fees, leverage, contract specifications, trigger rules, eligibility or jurisdiction settings.

## Production capability and environment isolation

- Support separate development, staging and production identities, credentials, data stores, workloads and deploy controls. Production must exclude demo identities, virtual payment paths and test fixtures.
- Keep production access denied by default. A feature flag alone grants no authority. Require independently verified regulatory authorization, commercial and data rights, capital, custody, financial controls, security and operational approval before enabling live orders or real payments.
- Establish official documentation, a signed agreement for the exact activity and environment, scoped credentials and independent approval before connecting to any real provider. Keep provider evidence distinct from broker eligibility, execution and ledger authorization.
- Use a database-driven multi-asset catalog with stable instrument identifiers and effective-dated specifications and policies. A listing alone confers no execution availability. Audit proposals, approvals and effective versions independently.


## Simulation and pricing

- Label demo accounts, funds, quotes and fills in interfaces and reports. Keep demo identities, credentials, storage and deployments isolated from any future live environment.
- Use approved external data or clearly labeled replay of sourced data. Synthetic prices may exist only as explicitly marked test fixtures. Never present fabricated prices as live or return a successful fill without a committed execution.
- Record reference and executable bid/ask, every markup, instrument, source and receive timestamps, quote ID and effective policy revisions. Apply independently approved variable spread rules. Never manipulate spreads to trigger stops or closeout.
- Block execution when quotes are missing, invalid, stale or lack an approved policy. Obtain approved handling for quote changes, gaps, requotes, market closures and execution rejection before enabling them.

## Execution, risk and accounting

- Preserve the requested executable price. If unavailable, follow approved reject/requote rules. Require affirmative requote acceptance and persist its complete history. Never silently substitute a price or change the execution model by asset class.
- Make the engine authoritative for order transitions, fills, positions, dealing-book entries and pre-trade risk. Serialize or enforce concurrency constraints where orders compete for the same account or exposure limits.
- Use stable idempotency keys, reject reuse with a different payload, and return the committed outcome for valid retries. A timeout is an unknown outcome until resolved by lookup.
- Keep execution, resulting accounting entries, required audit evidence and outbox records consistent at commit. Publish committed events through the outbox and design consumers for redelivery.
- Use fixed-point integers or decimal types throughout financial calculations. Use PostgreSQL NUMERIC or scaled integers and lossless wire representations. Document units, scale, rounding and overflow behavior at each boundary. Never use binary floating point for authoritative financial values.
- Post immutable double-entry journals that balance per book and currency. Correct posted entries with linked reversals and new postings. Separate customer and broker books, chart-of-account scopes and permissions. Link related entries by business event and reconcile balances to trades, positions, dealing records and approved cash movements.
- Maintain a complete append-only execution and administrative audit trail. Record actor or service identity, time, correlation IDs, decisions and reasons, relevant quote and policy references, and before/after values or version references for privileged changes. Restrict audit access and exclude secrets from records.
- Keep risk and closeout within the internal book. Margin-call 100% and stop-out 50% are proposals for review. Use configurable and jurisdiction-scoped rules only after approval. Never enable inferred restrictions or liquidation behavior.
- Keep margin scope explicit. Staging position bands preserve opening policy and FX evidence through partial closes. Account-wide tiers, leverage overrides and concentration limits require independently approved methodologies. Keep policy authorship, technical review, Finance approval and activation separate.
- Account-wide staging overlays can only raise the applicable instrument margin floor. Apply effective portfolio limits under the account admission lock. History storage and customer chart display require separate approved scope and can never grant execution authority.
- Crypto is the intended first funding rail. Require approved assets/networks, validated provider evidence, custody and reconciliation. Never credit a screenshot or unverified hash. Keep crypto operations separate from CFD trading ledgers.

## Security and delivery

- Enforce authentication and authorization server-side, including account ownership and WebSocket subscriptions. Require least privilege, separate staff permissions and strong authentication for privileged access. Audit policy approvals and emergency controls.
- Keep secrets out of source control, logs and browser bundles. Use isolated credentials, minimize personal data and use synthetic identities in automated tests.
- Keep contracts versioned and explicit about source of truth and financial types. Redis is disposable state. Apply database migrations through a reviewed and repeatable process.
- Test decimal boundaries, order races, stale quotes, retries and timeouts, recovery and event redelivery, balanced journals, access isolation and audit reconstruction. Use Jest for TypeScript, the selected engine's native test runner, and Playwright for browser workflows.
- Update affected documentation with changes and report verified checks and gaps. Keep live trading and real payments disabled until explicit production approval covering legal, compliance, risk, finance, security and operations.

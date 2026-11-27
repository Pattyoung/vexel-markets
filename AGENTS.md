# Repository instructions

## Scope and authority

Vexel Markets is a demo-only forex brokerage. The broker is the sole counterparty to every accepted order. Use external market data for pricing and apply approved, broker-controlled spread policies. Execute orders internally using instant execution semantics. Hedging and external order routing are prohibited across all environments, including fallback paths and admin tools.

Read the architecture, roadmap and decision register before changing a domain. Treat proposed choices as provisional and document approved changes with rationale and affected contracts. Product, Dealing, Risk and Finance must approve their respective rules before implementation. Missing rules block the affected operation. Never supply guessed spreads, leverage, margin, stop-out or execution parameters.

## Simulation and pricing

- Label demo accounts, funds, quotes and fills in interfaces and reports. Keep demo identities, credentials, storage and deployments isolated from any future live environment.
- Use approved external data or clearly labeled replay of sourced data. Synthetic prices may exist only as explicitly marked test fixtures. Never present fabricated prices as live or return a successful fill without a committed execution.
- Record quote source, instrument, source and receive timestamps, quote ID and pricing policy version. Apply only effective, approved spread configuration and preserve the executable bid and ask.
- Block execution when quotes are missing, invalid, stale or lack an approved policy. Obtain approved handling for quote changes, gaps, requotes, market closures and execution rejection before enabling them.

## Execution, risk and accounting

- Make the engine authoritative for order transitions, fills, positions, dealing-book entries and pre-trade risk. Serialize or enforce concurrency constraints where orders compete for the same account or exposure limits.
- Use stable idempotency keys, reject reuse with a different payload, and return the committed outcome for valid retries. A timeout is an unknown outcome until resolved by lookup.
- Keep execution, resulting accounting entries, required audit evidence and outbox records consistent at commit. Publish committed events through the outbox and design consumers for redelivery.
- Use fixed-point integers or decimal types throughout financial calculations. Use PostgreSQL NUMERIC or scaled integers and lossless wire representations. Document units, scale, rounding and overflow behavior at each boundary. Never use binary floating point for authoritative financial values.
- Post immutable double-entry journals that balance per book and currency. Correct posted entries with linked reversals and new postings. Separate customer and broker books, chart-of-account scopes and permissions. Link related entries by business event and reconcile balances to trades, positions, dealing records and approved cash movements.
- Maintain a complete append-only execution and administrative audit trail. Record actor or service identity, time, correlation IDs, decisions and reasons, relevant quote and policy references, and before/after values or version references for privileged changes. Restrict audit access and exclude secrets from records.
- Exposure monitoring and risk controls must operate entirely within the internal book. Any restriction or liquidation behavior requires explicit approval and audit coverage.

## Security and delivery

- Enforce authentication and authorization server-side, including account ownership and WebSocket subscriptions. Require least privilege, separate staff permissions and strong authentication for privileged access. Audit policy approvals and emergency controls.
- Keep secrets out of source control, logs and browser bundles. Use isolated credentials, minimize personal data and use synthetic identities in automated tests.
- Keep contracts versioned and explicit about source of truth and financial types. Redis is disposable state. Apply database migrations through a reviewed and repeatable process.
- Test decimal boundaries, order races, stale quotes, retries and timeouts, recovery and event redelivery, balanced journals, access isolation and audit reconstruction. Use Jest for TypeScript, the selected engine's native test runner, and Playwright for browser workflows.
- Update affected documentation with changes and report verified checks and gaps. Keep live trading and real payments disabled until explicit production approval covering legal, compliance, risk, finance, security and operations.

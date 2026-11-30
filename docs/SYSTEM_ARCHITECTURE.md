# System architecture

**Status** Proposed technical design for approval. The [PRD](PRD.md) and [repository rules](../AGENTS.md) define the confirmed operating model. The [foundation architecture](architecture.md) records the initial baseline. The [decision register](open-decisions.md) and PRD O01–O08 govern outstanding approvals.

The demo starts with one approved FX instrument, an approved sourced replay, virtual funding and a market order path for opening and fully closing positions. The broker is the sole counterparty. The broker retains the exposure of customer trades in its internal dealing book. External connectivity for pricing is read-only. No system component hedges or routes customer orders externally.

## Components and authority

Isolated staging extends the authoritative writer with pinned pending-margin reservations and portfolio stop-out when active instruments share reviewed liquidation settings. The account lock serializes admission, amendment and liquidation. Instrument locks follow in UUID order. Staging FX settlement dispositions use an independent request lock and leave immutable audit evidence.

| Component | Responsibility and trust boundary |
| --- | --- |
| Public website | Public product information, demo identification and entry links. No access to account or trading data. |
| Client portal | Registration, verification status, accounts, balances, funding status, history, statements and support. Uses the customer API. |
| Trading terminal | Browser quotes, order entry and outcomes, account metrics and positions. Uses authenticated commands and market and private account subscriptions. |
| Admin dashboard | Separate staff origin and session. Customer and account review, policy approvals, orders, exposure, dealing P&L, payments, reconciliation and audit. |
| NestJS API and WebSocket gateway | Authentication integration, subject and ownership checks, customer records and onboarding, admin workflows, read APIs and downstream command delegation. No direct writes to order or ledger state. |
| Identity provider | Credential lifecycle, customer authentication, staff MFA and session revocation. The API maps verified issuer and subject to local roles and relationships. |
| Market-data service | Read-only vendor adapters, instrument mapping, feed session and sequence checks, normalized reference records, replay provenance and feed health. No access to customer commands. |
| Trading engine | Pricing publishes durable executable quotes. Order management validates commands and controls lifecycle. Execution commits the broker-counterparty fill. Position and dealing modules record customer allocations and the broker mirror. Risk controls margin and exposure. Ledger posts linked journals. |
| Payments workflow | API records payment requests and adapter events. The engine owns reservations and financial posting via authenticated idempotent commands. Demo uses approved virtual funding. Provider adapters, cash settlement and real payment credentials are gated. |
| Workers | Publish the transactional outbox, build read models, reconcile and send notifications. An inbox deduplicates event application. |
| Audit | Domain owners append their own evidence atomically with each authoritative mutation. Restricted readers correlate records across domains. |
| Notifications | Post-commit in-app messages or approved provider delivery. Apply preferences, minimize payloads and track attempts. Delivery state has no effect on trades or postings. |

## Command and event paths

```mermaid
flowchart LR
    Web[Web applications] --> API[NestJS API and WebSocket gateway]
    API --> IdP[Identity provider]
    API --> Core[Trading and ledger engine]
    Vendor[External market data] --> Feed[Read-only adapters and sourced replay]
    Feed --> Core
    Core --> DB[(PostgreSQL)]
    API --> DB
    DB --> Worker[Outbox and projection workers]
    Worker --> Bus[NATS JetStream]
    Bus --> Views[Read models and notifications]
    Views --> API
```

The engine and API use separate PostgreSQL schemas and database roles within the demo cluster. The authoritative trading-account record and permission to trade belong to the engine. The API owns customer eligibility. An account activation or restriction that affects trading becomes effective for execution when the engine commits the versioned control update. Administration must show the pending state until then. API authorization is repeated at the engine boundary using authenticated delegated identity and the engine's account binding. Reject execution while required control inputs are unavailable or stale under the approved policy.

1. The adapter persists reference observations before forwarding their IDs to pricing. Pricing checks the feed epoch, applies the active approved spread and contract versions, and commits the executable quote before publication. A current quote or feed-state row supports authoritative validity checks during execution.
2. The API forwards a command synchronously over a private versioned HTTP interface. The engine commits idempotency outcome, order, execution, position changes, dealing record, risk state, required journals, audit and outbox together. Rejections also commit a reason and audit evidence. No vendor requests, payment calls or message publishes occur in this transaction.
3. The engine publishes through PostgreSQL outbox polling to JetStream. Workers acknowledge consumption after persisting the inbox marker and projection together. Redelivery and reconnect are expected. Private account streams use committed account versions and a consistent snapshot. Market streams may coalesce quotes and expose gaps and staleness.
4. Future payment adapters accept provider events into a durable inbox. If a payment outcome needs a financial action, the adapter submits an idempotent engine command. It reflects the posted result by event or lookup and can recover from restart between the two commits.

## Technology choices and rationale

| Choice | Rationale and validation |
| --- | --- |
| Next.js, React, TypeScript, Tailwind CSS and shadcn/ui | Share contracts and accessible components across four applications. Keep staff origins and builds isolated. Next.js also supports rendering public content and server-side session handling. |
| NestJS and TypeScript | Provide explicit module boundaries and request guards across APIs, adapters and gateways. Share generated TypeScript contracts with clients. Use runtime validation and decimal strings across language boundaries. |
| C#/.NET engine, provisional | Typed domain models and decimal or scaled-integer arithmetic fit an auditable execution core. Test numeric range, precision, latency and recovery before final approval. Java with BigDecimal remains the alternative if range or team fit warrants it. |
| PostgreSQL | Transactions, relational constraints and locking enforce invariants across trading, risk and books without a distributed commit. Partition high-volume quote or history storage only when measured need and reference retention justify it. |
| Redis | Optional disposable cache, throttling state and WebSocket fan-out assistance. Durable outcomes and authoritative limits remain in PostgreSQL. |
| Synchronous private HTTP, WebSockets and NATS JetStream | HTTP supplies request outcomes and lookup. WebSockets support browser updates. JetStream supports durable asynchronous delivery and replay with an outbox and idempotent consumers. |
| Docker and AWS candidate | Containers make the local demo reproducible. A proposed AWS deployment uses private container workloads, managed PostgreSQL, secret management and restricted object storage. Region, budget, residency and operations approval precede provisioning. |
| Jest, native engine tests and Playwright | Cover TypeScript contracts, financial vectors and concurrency, and cross-application customer and staff journeys. |

## Operations and verification

Keep engines horizontally replaceable while PostgreSQL serializes contested writes. Scale market-data ingestion, read projections and WebSocket fan-out independently after profiling. Use backward-compatible contracts and migrations, restore rehearsals, schema and book integrity checks, and a controlled command hold during uncertain recovery. Never promote stale projections into write authority. Monitor quote age, feed gaps, rejection reasons, command latency, lock contention, outbox lag, delivery failures, exposure utilization, audit gaps and reconciliation breaks. Set quantitative service targets and incident triggers under T06.

Read [database design](DATABASE_SCHEMA.md), [API contracts](API_DOCUMENTATION.md), [trading rules](TRADING_RULES.md), [ledger](FINANCIAL_LEDGER.md), [risk](RISK_MANAGEMENT.md), [security](SECURITY.md) and [compliance](COMPLIANCE.md) for the module contracts and approval gates.

## Local simulated backend slice

The [demo backend](DEMO_BACKEND.md) uses local identity and owns virtual-funds postings in an isolated PostgreSQL schema until the engine and identity-provider integrations exist. The production-oriented authority and payment boundaries above apply to later integrations.

The local market-data and pricing slice runs in the demo API. Its approved sourced replay, quote lineage, monitoring and execution guard are documented in the [pricing policy](PRICING_POLICY.md).

See the [production integration plan](PRODUCTION_INTEGRATION_PLAN.md) for provider contracts, procurement evidence and independent launch gates.

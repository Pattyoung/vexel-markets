# Architecture

## Technology baseline

Use a monorepo with separate Next.js applications, React and TypeScript, Tailwind CSS and shared shadcn/ui components. Use NestJS and TypeScript for the API and initially for market-data adapters. Use PostgreSQL for durable authoritative records, Redis for disposable caches, WebSockets for browser updates and NATS initially for asynchronous events. Use Docker for local integration and evaluate AWS as the default hosting candidate. Use Jest for TypeScript and Playwright for end-to-end browser flows.

Propose C#/.NET for the trading engine. Its decimal type supports explicit decimal arithmetic and its typed runtime can host the execution and accounting modules in one deployable. Validate range and scale against product requirements and PostgreSQL before committing. Java with BigDecimal is a viable alternative if precision requirements, team experience or prototype results favor it. Compare cross-language decimal contracts, transaction recovery and latency under a representative replay workload before approving the runtime. Use native tests for the engine.

## Boundaries and flow

1. The market-data service ingests a read-only external feed, normalizes vendor identifiers and records source timestamps and provenance. An approved replay feed can provide repeatable demo input.
2. The pricing module produces executable bid/ask quotes from validated input and a versioned spread policy. Stale or unusable quotes disable affected execution.
3. The terminal receives market and account updates through the authorized API WebSocket gateway. Clients submit commands to the API and resolve uncertain outcomes using order lookup. Reconnects recover from an authoritative snapshot and update cursor.
4. The API authenticates the user, checks account access and forwards a versioned command to the engine. The engine enforces trading status, order and quote validity, margin and internal exposure policy. Instant execution means a decision against the referenced executable quote under the approved quote-change policy. The policy must define when to reject or requote, and success requires a committed internal fill.
5. For the first vertical slice, colocate trading and ledger write modules so one PostgreSQL transaction can commit order outcome, fill, positions, internal dealing-book record, related journals, audit and outbox. Logical customer and broker books use distinct accounts and access scopes. The dealing book tracks the broker-side position and exposure, with traceability to accounting postings.
6. NATS distributes post-commit updates to reporting and read models. Durable consumers should use JetStream where replay is required, with idempotent handlers and commit-to-publish recovery. Projections and Redis caches can be rebuilt from durable records.
7. The admin dashboard exposes authorized customer/account support, policy management, exposure monitoring and reports. The payments boundary supports only simulated funding in the demo. Future provider adapters require separate approval and reconcile provider events to ledger entries.

Keep raw vendor quotes, executable quotes, order outcomes, positions and journals distinct. Version shared APIs and event schemas and encode financial quantities as decimal strings or explicitly scaled integers. Use provenance and correlation identifiers to reconstruct a trade from its input quote through the broker book and journals.

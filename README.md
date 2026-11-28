# Vexel Markets

Vexel Markets is the foundation for an international forex brokerage. The initial release is fully simulated. The broker is the internal counterparty to every execution, with external market data and broker-configured spreads. The model prohibits hedging and routing orders to external liquidity providers.

This repository includes four independent Next.js frontends, a simulated NestJS backend and the design documents. All current frontend data is simulated. The application entry points use the local demo API. Browser-only execution fixtures remain isolated from the integrated terminal.

## Repository layout

| Path | Planned responsibility |
| --- | --- |
| `apps/website` | Public brokerage site |
| `apps/client-portal` | Customer profile and trading-account workflows |
| `apps/trading-terminal` | Custom browser trading interface |
| `apps/admin-dashboard` | Staff operations, internal book, exposure and reports |
| `services/api` | NestJS API, identity integration, customers, accounts and payments |
| `services/market-data` | Read-only vendor adapters and normalized quote feed |
| `services/trading-engine` | Pricing, orders, risk, execution, positions, dealing and ledger modules |
| `packages/contracts`, `packages/ui` | Versioned cross-service contracts and shared frontend components |
| `infra` | Local Docker and future cloud infrastructure |
| `tests/e2e` | Playwright cross-application scenarios |
| `docs` | Architecture, delivery gates and unresolved decisions |

## Project documents

- [Repository rules](AGENTS.md)
- [Architecture](docs/architecture.md)
- [Implementation roadmap](docs/roadmap.md)
- [Decision register](docs/open-decisions.md)
- [Environment template](.env.example)

The environment template reserves demo settings for future services. Blank connection values are intentional and the template contains no credentials or trading policy defaults.

## Run the demo frontends

Use Node.js 20.9 or later and pnpm. Run the commands from the repository root.

| Command | Result |
| --- | --- |
| pnpm install | Install workspace dependencies |
| pnpm dev:website | Public website on port 3100 |
| pnpm dev:portal | Client portal on port 3101 |
| pnpm dev:terminal | Trading terminal on port 3102 |
| pnpm dev:admin | Admin dashboard on port 3103 |
| pnpm build | Build and type-check all four apps |
| pnpm test | Run Jest frontend tests |
| pnpm exec playwright install chromium | Install the browser for end-to-end testing |
| pnpm test:e2e | Run the Playwright terminal workflow |

Set PLAYWRIGHT_CHANNEL=msedge to run browser tests with an installed Microsoft Edge. Set PLAYWRIGHT_REUSE_TERMINAL=1 when port 3102 already serves the terminal you want to test.

In non-local deployments, configure NEXT_PUBLIC_PORTAL_URL and NEXT_PUBLIC_TERMINAL_URL at build time for the website and portal links. Keep this fixture workspace private. Website sign-in, account workflows and staff readouts connect to the local backend. Use fictional identities and virtual funds. Pending orders, stop-loss, take-profit and calculated margin metrics require approved policies. This frontend does not connect to a production service.

The terminal uses TradingView Lightweight Charts with attribution on the chart page. See the package LICENSE and NOTICE for distribution requirements.

- [Frontend design](docs/UI_UX_DESIGN.md)
- [Multi-asset trading scope](docs/TRADING_PRODUCT_SCOPE.md)
- [System architecture](docs/SYSTEM_ARCHITECTURE.md)

## Demo backend

See the [integrated demo guide](docs/DEMO_INTEGRATION.md) for the four-app workflow. See the [demo backend guide](docs/DEMO_BACKEND.md) for startup, migrations, API routes, PostgreSQL privileges and test commands.

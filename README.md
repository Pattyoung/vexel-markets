# Vexel Markets

Vexel Markets is an international CFD brokerage platform under development. Vexel is the internal counterparty to every accepted order. The platform keeps real-money trading and funding disabled.

Start the four web apps, demo API and isolated staging gateway together with `pnpm local:acceptance`. Use Node.js 22.13 or later in the Node 22 line and pnpm 11.25.0. The [local testing guide](docs/LOCAL_TESTING_GUIDE.md) covers prerequisites, credentials and browser addresses. The [readiness report](docs/PLATFORM_READINESS_REPORT.md) distinguishes verified workflows, fixture data and outstanding dependencies.

| Directory | Contents |
| --- | --- |
| `apps/website`, `apps/client-portal` | Public website, demo identity and virtual account workflows |
| `apps/trading-terminal` | Integrated demo at the root and isolated customer terminal at `/live` |
| `apps/admin-dashboard` | Demo staff screens and the staging approval workspace |
| `services/api` | Demo NestJS API, isolated staging and live gateways, migrations and integration tests |
| `packages/contracts`, `packages/ui` | Shared contracts and components |
| `infra` | API Docker build and database provisioning scripts |
| `tests/e2e` | Playwright customer and staff scenarios |

See the [acceptance tests](docs/PLATFORM_ACCEPTANCE_TESTS.md), [architecture](docs/SYSTEM_ARCHITECTURE.md), [production roadmap](docs/PRODUCTION_BROKERAGE_ROADMAP.md), and [decision register](docs/open-decisions.md). The terminal uses TradingView Lightweight Charts. See its LICENSE and NOTICE for distribution requirements.

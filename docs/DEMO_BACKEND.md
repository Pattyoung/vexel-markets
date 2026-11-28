# Demo backend

The NestJS API implements identity, catalog and virtual-funds operations against PostgreSQL. It listens on loopback and requires TRADING_MODE=demo. The four frontends use the [integrated local demo](DEMO_INTEGRATION.md) for supported workflows. The optional sourced replay generates demo quotes after policy approval. See the [pricing policy](PRICING_POLICY.md) for setup and monitoring.

## Run locally

1. Provision a dedicated empty PostgreSQL 16+ database for the demo. Copy the repository environment template to .env and configure DATABASE_URL and DEMO_INVITATION_CODE. Use an independently generated invitation of at least 32 characters. Use fictional emails under .test.
2. Run `pnpm install` and `pnpm --filter @vexel/api build` from the repository root.
3. Set DATABASE_URL to a database migration-owner connection and run `pnpm --filter @vexel/api migrate`. The runner records migration hashes and refuses modified applied migrations.
4. Change DATABASE_URL to a separate runtime account. Grant the privileges shown below. Run `pnpm --filter @vexel/api dev`. The default URL is http://127.0.0.1:3200/v1.
5. To provision a staff fixture, set DEMO_STAFF_EMAIL, DEMO_STAFF_PASSWORD, DEMO_STAFF_TOTP_SECRET and DEMO_STAFF_ROLE in the local environment and run `pnpm --filter @vexel/api staff` with the migration-owner connection. Import the base32 secret into a TOTP authenticator. Remove bootstrap secrets from the environment after provisioning.

The API uses local, opaque 15-minute bearer sessions with database-backed revocation, scrypt password hashing, staff TOTP with replay protection, and per-process request throttling. The TOTP seed is readable by the trusted database credential used for authentication. Isolate the database and treat its credentials and backups as sensitive. External identity, MFA lifecycle, distributed throttling, and a reviewed secret storage and deployment policy remain prerequisites for shared operation.

Example privileges for a pre-created, non-owner runtime role named vexel_demo_api. Restrict its connection to this demo database. Keep the migration and bootstrap credentials out of the web process.

```sql
GRANT USAGE ON SCHEMA vexel TO vexel_demo_api;
GRANT SELECT ON vexel.users, vexel.customers, vexel.sessions, vexel.trading_accounts,
  vexel.instruments, vexel.audit_events, vexel.ledger_accounts, vexel.operations,
  vexel.journals, vexel.ledger_entries, vexel.account_balances TO vexel_demo_api;
GRANT INSERT ON vexel.users, vexel.customers, vexel.sessions, vexel.trading_accounts,
  vexel.instruments, vexel.audit_events, vexel.ledger_accounts, vexel.operations,
  vexel.journals, vexel.ledger_entries TO vexel_demo_api;
GRANT UPDATE (display_name,status,mfa_last_step) ON vexel.users TO vexel_demo_api;
GRANT UPDATE (status) ON vexel.customers, vexel.trading_accounts TO vexel_demo_api;
GRANT UPDATE (listed) ON vexel.instruments TO vexel_demo_api;
GRANT UPDATE (expires_at) ON vexel.sessions TO vexel_demo_api;
GRANT DELETE ON vexel.sessions TO vexel_demo_api;
GRANT SELECT ON vexel.price_policies, vexel.price_approvals, vexel.market_heads,
  vexel.reference_ticks, vexel.broker_quotes, vexel.market_incidents TO vexel_demo_api;
GRANT INSERT ON vexel.price_policies, vexel.price_approvals, vexel.market_heads,
  vexel.reference_ticks, vexel.broker_quotes, vexel.market_incidents TO vexel_demo_api;
GRANT UPDATE (policy_id,provider,provider_symbol,state) ON vexel.market_heads TO vexel_demo_api;
GRANT SELECT, INSERT ON vexel.order_decisions TO vexel_demo_api;
GRANT SELECT ON vexel.dealing_allocations, vexel.dealing_positions, vexel.dealing_exposure TO vexel_demo_api;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA vexel TO vexel_demo_api;
```

The authorization matrix is enforced by the API per endpoint. The trusted API runtime has the database read access required across roles. Customer API responses do not expose broker accounts or staff audit records.

## API routes

All paths below are under /v1. Send Authorization: Bearer with the login token on authenticated routes. The server returns X-Correlation-Id for tracing.

| Access | Method and path | Inputs or outcome |
| --- | --- | --- |
| Public | GET /health | API liveness |
| Invited fictional user | POST /onboarding/registrations | email, password, displayName, invitation |
| Public | POST /auth/login | email, password, and staff otp |
| Authenticated | GET /me, POST /auth/logout | Profile and current session revocation |
| Customer | PATCH /me | displayName |
| Customer | GET /accounts, POST /accounts, GET /accounts/:id | Own accounts, create with currency USD, or read ledger balance |
| Customer | POST /accounts/:id/deposits, POST /accounts/:id/withdrawals | amount and currency USD |
| Customer | POST /transfers | sourceId, destinationId, amount and currency USD. Both accounts belong to the same customer. |
| Customer | GET /accounts/:id/transactions | History with optional before cursor from nextCursor |
| Customer | GET /transactions/:id, GET /transactions/requests/:key | Scoped receipt lookup by operation ID or original key |
| Customer | GET /instruments | Listed demo catalog metadata |
| Operations | GET /admin/users, /admin/customers, /admin/accounts | Demo directories |
| Operations | PATCH /admin/users/:id/status, /admin/customers/:id/status, /admin/accounts/:id/status | status and reason. User mutations are limited to customer users. |
| Catalog | GET and POST /admin/instruments | POST takes symbol, name, assetClass, baseCurrency and quoteCurrency |
| Catalog | PATCH /admin/instruments/:id/listing | status listed or unlisted, and reason. Listing does not enable trading. |
| Auditor | GET /admin/audit-events | Recent append-only evidence |
| Finance, auditor | GET /admin/operations/:id/journals, GET /admin/reconciliation | Journal lines and point-in-time reconciliation |

## Posting and recovery

Financial requests require an Idempotency-Key of 16–100 ASCII letters, digits, underscores or hyphens. Scope is per actor across payment mutations. A committed matching retry returns the original receipt. A changed payload returns 409. After a timeout, look up the original key and retry the same request with the same key if necessary. A missing receipt can mean the transaction is still in flight.

Amounts use JSON strings and accept a maximum of two fractional digits and sixteen whole digits. The API canonicalizes using integer cents and PostgreSQL stores exact numeric values. Cash deposit credits the customer virtual liability against the virtual control account and posts a separate balanced broker virtual settlement journal. Virtual withdrawal removes virtual funds by reversing the directions of a new posting. Transfers debit and credit the relevant customer liabilities within the customer book. None of these events represents cash held or sent.

The runtime locks ownership and status and serializes competing account mutations. An operation, its journals, ledger entries and audit record commit together. PostgreSQL verifies that required journals match the posting template, balances each book and currency, prevents changes to posted rows and seals journals against later entries. Migration 005 requires actor-owned operation accounts, a nonnegative final balance for virtual debits and exactly one matching posting audit event. This applies to new postings. Reconcile historical records before an upgrade.

Invented instruments, trading policy values and margin calculations are outside this implementation. General-purpose adjustments and ledger corrections require an approved append-only reversal workflow.

## Verify

Run `pnpm --filter @vexel/api test` for money unit tests and `pnpm --filter @vexel/api test:integration` for HTTP and database integrity tests. The integration runner starts a temporary PostgreSQL cluster by default. Alternatively set TEST_DATABASE_URL to a dedicated disposable database. The suite applies migrations and creates fixture records there.

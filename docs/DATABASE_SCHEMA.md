# Database schema

**Status** Proposed normalized PostgreSQL logical model. This is a schema specification for review before migrations. See the [system architecture](SYSTEM_ARCHITECTURE.md) for write ownership.

Use opaque IDs, UTC timestamptz, foreign keys with deletion restricted for preserved history, and explicit version and effective-time columns for mutable aggregates and policies. Store monetary values, prices, rates and quantities as exact NUMERIC or validated scaled integers. T01 determines each field's approved range and scale. Store currency as a foreign key to currencies. All transaction tables live in an isolated demo database deployment. Append-only records are marked **A**. Current-state rows are mutable through their owning module.

## Identity, administration and onboarding

| Relation | Key fields and constraints |
| --- | --- |
| identity.users | id PK, issuer, subject, status, created_at. Unique issuer plus subject. |
| identity.customers | id PK, user_id FK unique for individual customer scope, eligibility_state, eligibility_version, created_at. Business customer modeling is subject to approval. |
| identity.verification_records **A** | id PK, customer_id FK, case_key, version, provider_reference, check_type, state, reviewer_user_id FK, evidence_ref, reviewed_at. Unique case_key plus version. Evidence lives in restricted storage. |
| identity.administrative_users | user_id PK and FK, staff_status. |
| identity.roles, identity.permissions | id PK, code unique in each table. |
| identity.role_permissions, identity.staff_roles | Composite PK over the corresponding role and permission or administrative user FKs. Scoped grants require an explicit approved scope model. |
| identity.disclosure_versions, identity.disclosure_acceptances **A** | Disclosure id, type, version, content reference and hash, market scope and effective time. Acceptance references customer and disclosure version, with captured time and evidence. |

## Trading, pricing and risk

| Relation | Key fields and constraints |
| --- | --- |
| core.trading_accounts | id PK, customer_id FK, currency FK, state, eligibility_version, account_version. Trading checks use this authoritative state. |
| core.currencies, core.instruments | Currency code PK. Instrument id PK and symbol unique. Base and quote currency FKs and distinct currency constraint for FX. |
| core.contract_specifications **A** | id PK, instrument_id FK, version, effective interval, contract size, price tick, lot step, session calendar version. Unique instrument and version. No overlapping active intervals within a scope. |
| market.sources, market.source_instruments | Source id PK. Mapping PK on source and vendor symbol, with instrument FK. Version mapping when historical symbols or meaning change. |
| market.reference_quotes **A** | id PK, source and instrument FKs, feed epoch, sequence or stable source key, source_at, received_at, replay_run_id if applicable, normalized price fields. Unique source, instrument and feed-event identity. |
| core.spread_configurations **A** | id PK, instrument and approved scope, version, method and approved parameters, approver, effective interval. Enforce one effective selection per scope and approved precedence across scopes. |
| core.quotes **A** | id PK, reference_quote_id, contract_spec_id, spread_config_id and instrument_id FKs, executable bid and ask, published_at, valid_until, feed epoch and pricing scope. Positive prices, ask at least bid. Composite references enforce instrument agreement. Additional source inputs, if approved, use a quote-to-reference join. |
| core.feed_states | Instrument or scoped feed key PK, current epoch, state, last verified sequence and timestamp. Epoch changes invalidate quotes according to the approved policy. |
| core.orders | id PK, account and instrument FKs, order type, side, quantity, optional target position, state, version, submitted_quote_id FK, created_at. Same-account and same-instrument constraints apply to targeted positions. |
| core.order_events, core.requotes **A** | Order event PK order_id and version with state, reason and actor. Requote id PK references order, replacement quote, expiry and originating order version. Acceptance is recorded as a single-use order event. |
| core.executions **A** | id PK, order_id FK, fill sequence, used_quote_id FK, executed side/quantity/price, risk decision FK, event_id FK and executed_at. Unique order and fill sequence. MVP additionally limits each order to one execution. |
| core.positions | id PK, account and instrument FKs, state, remaining quantity, version, opened_at, closed_at. Cardinality and lot behavior depend on B08. |
| core.position_history **A** | PK position_id plus version, execution_id FK for trade changes, quantity delta, post-change state and quantity, effective_at. Position allocation rows link each fill to one or more positions or lots with quantities. |
| core.dealing_entries **A** | id PK, execution_id FK unique, broker book FK, signed broker quantity, linked business event. Derive internal inventory and P&L from dealing entries and approved marks. |
| core.risk_limits **A** | id PK, limit scope and metric FKs or typed keys, version, approved value/unit, interval, approver. One active policy per metric and scope. |
| core.risk_scope_states, core.exposure_records (history **A**) | Mutable scope state keyed by scope and instrument or currency as applicable, with version and current utilization. Exposure records are append-only snapshots or deltas keyed by scope and version, tied to event, mark and policy versions as applicable. |
| core.risk_decisions **A** | id PK, order_id FK, evaluated quote, recorded policy and input references, evaluated_at, result and reason. A join records each evaluated limit version and its before and proposed after usage. |

### Supporting relations

- market.feed_runs records source, adapter version, replay dataset fingerprint, clock metadata and start/end timestamps. market.reference_quotes references its feed run for replay provenance.
- core.session_calendar_versions records the approved market calendar and version. Session and exception rows carry intervals and reference that version.
- core.quote_heads has a unique instrument and pricing scope key and references the current committed quote and matching feed epoch. Quote publication and execution coordinate through these rows where the approved price-change policy requires comparison.
- core.position_allocations records execution, position and allocation sequence as a composite key, with signed quantity and optional approved lot reference. core.risk_decision_limits records decision and limit version as its composite key with before and proposed utilization.
- core.policy_approvals stores immutable approval evidence with an explicit FK to the policy version through typed approval relations. The activated version is selected from the approved effective interval.
- Later, core.order_triggers references the pending order or protected position and stores version, trigger conditions and expiry. Trigger, cancel and expiry outcomes are order or protection history events. notifications.deliveries references the source event and recipient and uses a unique event, recipient and channel key. Retain each attempt separately.

## Financial, payments and evidence

| Relation | Key fields and constraints |
| --- | --- |
| core.business_events **A** | id PK, event kind, stable origin key unique within kind, correlation_id and occurred_at. Links executions, postings and evidence. |
| core.ledger_books, core.ledger_accounts | Book id PK and type. Account id PK, book_id and currency FKs, chart code, normal side and optional trading account FK. Unique approved account identity within book and currency. |
| core.journals, core.ledger_entries **A** | Journal id PK, event_id FK, book/currency scope, posting purpose and optional reversal_of_journal_id FK. Unique event/book/currency/purpose. Entry PK journal_id and line_no, ledger_account_id FK, debit or credit, positive amount. Composite FKs enforce matching book and currency. |
| core.fund_reservations | id PK, account_id FK, currency, amount, lifecycle state, stable origin key unique and version. Release and consumption are recorded in immutable fund events. |
| payments.deposits, payments.withdrawals | id PK, trading account FK, currency, positive amount, state, provider and external reference where applicable, version. External IDs unique per provider and operation. Withdrawal references an engine reservation when applicable. |
| core.transfers | id PK, source and destination trading account FKs, amount, currency, status, event reference and version. Distinct accounts. MVP excludes transfers. |
| payments.operation_events, payments.provider_events **A** | Operation lifecycle records with explicit typed operation FKs, unique operation/version. Provider inbox PK provider/event key, payload hash and receipt timestamp. Store sensitive payload separately under restricted access. |
| core.reconciliation_runs, core.reconciliation_items **A** | Run records a cutoff, input versions, report reference and totals. Item records break type, identifiers and difference. Append assignments, comments and dispositions in a separate item event relation. |
| Domain audit_events **A** | id PK, actor identity or service principal, action, target type/key, event or correlation ID, occurred_at, reason and evidence or version references. Append within each owning mutation transaction. |
| Domain command_receipts, outbox, consumer_inbox | Receipt unique by principal, account or resource, action and idempotency key, with payload hash and committed response. Outbox event id PK with aggregate/version, schema version and payload. Consumer inbox PK consumer and event id. Keep dispatch metadata separate from immutable event content. |

For versioned policies, keep approvals and activation evidence immutable. Enforce material state transitions through an owning writer. Cross-row invariants, including balanced journals, cumulative fill quantities and dealing mirrors, require guarded transactional posting and constraint checks. Restrict ordinary roles from independently inserting incomplete journal groups or changing posted rows.

Index orders and positions by account and time or status, quotes by instrument and publication time, executions by order and used quote, ledger entries by ledger account and journal, and audit by target, time and correlation. Lock trading accounts in ID order, then risk scope rows in stable order, then relevant order and position records in stable order across mutations. Serialize policy and feed-state changes against the applicable checks, or use database isolation with bounded retries. Keep dependent history and retained evidence reachable when archiving. Test recovery and reconciliation using the [ledger design](FINANCIAL_LEDGER.md).
CREATE OR REPLACE VIEW vexel.live_market_permissions AS
SELECT p.id AS policy_id,v.id AS entitlement_id,p.instrument_id,p.provider,p.provider_symbol,
  v.terms->>'liveStatus' AS status,
  coalesce(v.terms->'customerDisplay'='true'::jsonb,false) AS customer_display,
  coalesce(v.terms->'derivedPricing'='true'::jsonb,false) AS derived_pricing,
  v.effective_to
FROM vexel.price_policies p JOIN vexel.effective_trading_versions v ON v.instrument_id=p.instrument_id AND v.kind='entitlement'
WHERE p.provider='kraken-spot'
  AND v.terms->>'provider'=p.provider AND v.terms->>'feed'='kraken-spot-wsv2-book'
  AND v.terms->>'providerSymbol'=p.provider_symbol
  AND clock_timestamp()>=v.effective_from AND clock_timestamp()<v.effective_to
  AND v.terms->>'liveStatus' IN ('LIVE_AUTHORIZED','LIVE_INTERNAL_ONLY')
  AND v.terms->'internalUse'='true'::jsonb
  AND length(trim(coalesce(v.terms->>'agreementReference','')))>0
  AND (v.terms->>'liveStatus'='LIVE_INTERNAL_ONLY' OR (
    v.terms->'customerDisplay'='true'::jsonb AND v.terms->'derivedPricing'='true'::jsonb
    AND v.terms->'commercialExecution'='true'::jsonb
  ));

CREATE FUNCTION vexel.check_live_trade_permission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel.live_market_permissions p JOIN vexel.market_heads h ON h.policy_id=p.policy_id
    JOIN vexel.instruments i ON i.id=p.instrument_id AND i.listed
    WHERE p.entitlement_id=NEW.entitlement_id AND p.provider=NEW.provider AND p.provider_symbol=NEW.symbol)
  THEN RAISE EXCEPTION 'Live trade permission expired or revoked' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER valid_live_trade_permission BEFORE INSERT ON vexel.live_market_trades
FOR EACH ROW EXECUTE FUNCTION vexel.check_live_trade_permission();

CREATE FUNCTION vexel.check_live_quote_permission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel.broker_quotes q JOIN vexel.live_market_permissions p ON p.policy_id=q.policy_id
    JOIN vexel.market_heads h ON h.policy_id=p.policy_id JOIN vexel.instruments i ON i.id=p.instrument_id AND i.listed
    JOIN vexel.reference_ticks r ON r.id=q.reference_id
    WHERE q.id=NEW.quote_id AND p.entitlement_id=NEW.entitlement_id AND p.derived_pricing
      AND r.provider=p.provider AND r.instrument_id=p.instrument_id AND r.replay_at IS NULL AND r.source_at IS NOT NULL
      AND q.valid_until<=p.effective_to AND q.valid_until>clock_timestamp())
  THEN RAISE EXCEPTION 'Live quote permission expired or revoked' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER valid_live_quote_permission BEFORE INSERT ON vexel.live_quote_authority
FOR EACH ROW EXECUTE FUNCTION vexel.check_live_quote_permission();

CREATE TABLE vexel.execution_environment (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  environment text NOT NULL CHECK(environment IN ('demo','live'))
);
INSERT INTO vexel.execution_environment (environment) VALUES ('demo');
CREATE TRIGGER immutable_execution_environment BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.execution_environment
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

-- This schema bundle owns the existing demo ledger. A future live bundle uses a separate database.
CREATE FUNCTION vexel.require_demo_execution_environment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel.execution_environment WHERE environment='demo')
  THEN RAISE EXCEPTION 'Demo ledger requires the demo execution database' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER demo_execution_environment BEFORE INSERT ON vexel.execution_fills
FOR EACH ROW EXECUTE FUNCTION vexel.require_demo_execution_environment();
CREATE TRIGGER demo_account_environment BEFORE INSERT ON vexel.trading_accounts
FOR EACH ROW EXECUTE FUNCTION vexel.require_demo_execution_environment();
CREATE TRIGGER demo_cash_environment BEFORE INSERT ON vexel.operations
FOR EACH ROW EXECUTE FUNCTION vexel.require_demo_execution_environment();

-- Read-only candidate validation. It grants no execution authority to this database.
CREATE VIEW vexel.live_executable_quote_candidates AS
SELECT q.id AS quote_id,q.instrument_id,q.bid,q.ask,q.valid_until,r.id AS reference_id,r.source_at,
  p.entitlement_id,q.policy_id,r.provider,v.id AS execution_policy_id,k.id AS risk_policy_id
FROM vexel.broker_quotes q JOIN vexel.reference_ticks r ON r.id=q.reference_id
JOIN vexel.live_quote_authority a ON a.quote_id=q.id
JOIN vexel.live_market_permissions p ON p.policy_id=q.policy_id AND p.entitlement_id=a.entitlement_id
JOIN vexel.market_heads h ON h.policy_id=q.policy_id AND h.state->>'quoteId'=q.id::text AND h.state->>'status'='available'
JOIN vexel.instruments i ON i.id=q.instrument_id AND i.listed
JOIN vexel.effective_trading_versions v ON v.instrument_id=q.instrument_id AND v.kind='execution' AND v.terms->>'environment'='live'
JOIN vexel.effective_trading_versions k ON k.instrument_id=q.instrument_id AND k.kind='risk' AND k.terms->>'environment'='live'
WHERE p.status='LIVE_AUTHORIZED' AND p.customer_display AND p.derived_pricing
  AND q.valid_until>clock_timestamp() AND r.replay_at IS NULL AND r.provider=p.provider AND r.source_at IS NOT NULL
  AND v.effective_from<=clock_timestamp() AND v.effective_to>clock_timestamp()
  AND k.effective_from<=clock_timestamp() AND k.effective_to>clock_timestamp();

CREATE TABLE vexel.automation_worker_failures (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  work_type text NOT NULL CHECK(work_type IN ('instruction','risk')),
  work_id uuid NOT NULL,
  error_code text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX automation_failure_lookup ON vexel.automation_worker_failures(work_type,work_id,occurred_at DESC);
CREATE TRIGGER immutable_automation_failures BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.automation_worker_failures
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

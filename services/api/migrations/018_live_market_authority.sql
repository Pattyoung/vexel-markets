CREATE VIEW vexel.live_market_permissions AS
SELECT p.id AS policy_id, v.id AS entitlement_id, p.instrument_id, p.provider, p.provider_symbol,
  v.terms->>'liveStatus' AS status,
  coalesce(v.terms->'customerDisplay'='true'::jsonb,false) AS customer_display,
  coalesce(v.terms->'derivedPricing'='true'::jsonb,false) AS derived_pricing,
  v.effective_to
FROM vexel.price_policies p JOIN vexel.effective_trading_versions v ON v.instrument_id=p.instrument_id AND v.kind='entitlement'
WHERE p.provider='kraken-spot'
  AND v.terms->>'provider'=p.provider AND v.terms->>'feed'='kraken-spot-wsv2-book'
  AND v.terms->>'providerSymbol'=p.provider_symbol
  AND v.terms->>'liveStatus' IN ('LIVE_AUTHORIZED','LIVE_INTERNAL_ONLY')
  AND v.terms->'internalUse'='true'::jsonb
  AND length(trim(coalesce(v.terms->>'agreementReference','')))>0
  AND (v.terms->>'liveStatus'='LIVE_INTERNAL_ONLY' OR (
    v.terms->'customerDisplay'='true'::jsonb AND v.terms->'derivedPricing'='true'::jsonb
    AND v.terms->'commercialExecution'='true'::jsonb
  ));

CREATE TABLE vexel.live_quote_authority (
  quote_id uuid PRIMARY KEY REFERENCES vexel.broker_quotes,
  entitlement_id uuid NOT NULL REFERENCES vexel.trading_versions
);
CREATE TABLE vexel.live_market_trades (
  provider text NOT NULL, symbol text NOT NULL, trade_id text NOT NULL,
  entitlement_id uuid NOT NULL REFERENCES vexel.trading_versions,
  source_at timestamptz NOT NULL, received_at timestamptz NOT NULL, raw jsonb NOT NULL,
  PRIMARY KEY(provider,symbol,trade_id)
);
CREATE TRIGGER immutable_live_market_trades BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.live_market_trades
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_live_quote_authority BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.live_quote_authority
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE FUNCTION vexel.block_live_demo_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM vexel.broker_quotes q JOIN vexel.reference_ticks r ON r.id=q.reference_id
    WHERE q.id=NEW.quote_id AND r.provider<>'sourced-replay')
  THEN RAISE EXCEPTION 'Live quotes are isolated from the demo execution ledger' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER prevent_live_fills_in_demo BEFORE INSERT ON vexel.execution_fills
FOR EACH ROW EXECUTE FUNCTION vexel.block_live_demo_execution();

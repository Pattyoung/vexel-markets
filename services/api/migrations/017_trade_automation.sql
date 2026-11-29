CREATE TABLE vexel.trade_instructions (
 id uuid PRIMARY KEY, account_id uuid NOT NULL REFERENCES vexel.trading_accounts,
 actor_id uuid NOT NULL REFERENCES vexel.users, instrument_id uuid NOT NULL REFERENCES vexel.instruments,
 position_id uuid, kind text NOT NULL CHECK(kind IN ('limit','stop','stop_limit','protection')),
 side text NOT NULL CHECK(side IN ('buy','sell')), lots numeric,
 specification_id uuid NOT NULL REFERENCES vexel.trading_versions,
 entitlement_id uuid NOT NULL REFERENCES vexel.trading_versions,
 execution_policy_id uuid NOT NULL REFERENCES vexel.trading_versions,
 risk_policy_id uuid NOT NULL REFERENCES vexel.trading_versions,
 CHECK ((kind='protection' AND position_id IS NOT NULL AND lots IS NULL)
 OR (kind<>'protection' AND position_id IS NULL AND lots IS NOT NULL AND lots>0))
);
CREATE UNIQUE INDEX trade_protection_position ON vexel.trade_instructions(position_id) WHERE kind='protection';
CREATE INDEX trade_instructions_account ON vexel.trade_instructions(account_id,id);
CREATE TABLE vexel.trade_instruction_events (
 sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 instruction_id uuid NOT NULL REFERENCES vexel.trade_instructions,
 actor_id uuid NOT NULL REFERENCES vexel.users,
 status text NOT NULL CHECK(status IN ('working','armed','cancelled','expired','filled','rejected')),
 reason text NOT NULL, terms jsonb NOT NULL,
 quote_id uuid REFERENCES vexel.broker_quotes,
 order_id uuid UNIQUE REFERENCES vexel.order_decisions,
 occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX trade_instruction_history ON vexel.trade_instruction_events(instruction_id,sequence DESC);
CREATE TABLE vexel.trade_instruction_requests (
 account_id uuid NOT NULL REFERENCES vexel.trading_accounts,
 request_key text NOT NULL, fingerprint text NOT NULL,
 sequence bigint NOT NULL REFERENCES vexel.trade_instruction_events,
 PRIMARY KEY(account_id,request_key)
);
CREATE VIEW vexel.current_trade_instructions AS
SELECT i.*,e.sequence,e.status,e.reason,e.terms,e.quote_id,e.order_id,e.occurred_at
FROM vexel.trade_instructions i JOIN LATERAL (
 SELECT * FROM vexel.trade_instruction_events e WHERE e.instruction_id=i.id ORDER BY sequence DESC LIMIT 1
) e ON true;
CREATE TABLE vexel.automated_risk_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, account_id uuid NOT NULL REFERENCES vexel.trading_accounts,
 risk_policy_id uuid NOT NULL REFERENCES vexel.trading_versions, status text NOT NULL
 CHECK(status IN ('healthy','margin_call','stop_out','valuation_unavailable')), evidence jsonb NOT NULL,
 order_id uuid UNIQUE REFERENCES vexel.order_decisions,
 occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX automated_risk_history ON vexel.automated_risk_events(account_id,id DESC);
DO $$
DECLARE relation text;
BEGIN
 FOREACH relation IN ARRAY ARRAY['trade_instructions','trade_instruction_events','trade_instruction_requests','automated_risk_events']
 LOOP
  EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.%I FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change()',relation);
 END LOOP;
END;
$$;

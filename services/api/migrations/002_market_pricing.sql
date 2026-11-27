CREATE TABLE vexel.price_policies (
  id uuid PRIMARY KEY,
  instrument_id uuid NOT NULL REFERENCES vexel.instruments,
  provider text NOT NULL,
  provider_symbol text NOT NULL,
  tick text NOT NULL,
  spread_ticks integer NOT NULL CHECK (spread_ticks > 0),
  max_age_ms integer NOT NULL CHECK (max_age_ms > 0),
  future_skew_ms integer NOT NULL CHECK (future_skew_ms >= 0 AND future_skew_ms < max_age_ms),
  max_move_bps integer NOT NULL CHECK (max_move_bps BETWEEN 1 AND 10000),
  recovery_ticks integer NOT NULL CHECK (recovery_ticks >= 2),
  proposed_by uuid NOT NULL REFERENCES vexel.users,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id,instrument_id,provider,provider_symbol)
);
CREATE TABLE vexel.price_approvals (
  policy_id uuid PRIMARY KEY REFERENCES vexel.price_policies,
  approved_by uuid NOT NULL REFERENCES vexel.users,
  approved_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE vexel.market_heads (
  instrument_id uuid PRIMARY KEY REFERENCES vexel.instruments,
  policy_id uuid NOT NULL REFERENCES vexel.price_approvals,
  provider text NOT NULL,
  provider_symbol text NOT NULL,
  state jsonb NOT NULL,
  UNIQUE (provider,provider_symbol),
  FOREIGN KEY (policy_id,instrument_id,provider,provider_symbol)
    REFERENCES vexel.price_policies (id,instrument_id,provider,provider_symbol)
);
CREATE TABLE vexel.reference_ticks (
  id uuid PRIMARY KEY,
  provider text NOT NULL,
  dataset text NOT NULL,
  epoch uuid NOT NULL,
  instrument_id uuid REFERENCES vexel.instruments,
  raw jsonb NOT NULL,
  source_at timestamptz,
  received_at timestamptz NOT NULL,
  replay_at timestamptz,
  normalized jsonb,
  disposition text NOT NULL
);
CREATE TABLE vexel.broker_quotes (
  id uuid PRIMARY KEY,
  instrument_id uuid NOT NULL REFERENCES vexel.instruments,
  policy_id uuid NOT NULL REFERENCES vexel.price_approvals,
  reference_id uuid NOT NULL UNIQUE REFERENCES vexel.reference_ticks,
  bid numeric NOT NULL,
  ask numeric NOT NULL CHECK (ask > bid AND bid > 0),
  published_at timestamptz NOT NULL,
  valid_until timestamptz NOT NULL CHECK (valid_until > published_at)
);
CREATE INDEX broker_quotes_history ON vexel.broker_quotes (instrument_id,published_at DESC,id DESC);
CREATE TABLE vexel.market_incidents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  instrument_id uuid REFERENCES vexel.instruments,
  provider text NOT NULL,
  state text NOT NULL,
  reason text NOT NULL,
  reference_id uuid REFERENCES vexel.reference_ticks,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_price_policies BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.price_policies FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_price_approvals BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.price_approvals FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_reference_ticks BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.reference_ticks FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_broker_quotes BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.broker_quotes FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_market_incidents BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.market_incidents FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE TABLE vexel.order_decisions (
  id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES vexel.users,
  account_id uuid NOT NULL REFERENCES vexel.trading_accounts,
  instrument_id uuid NOT NULL REFERENCES vexel.instruments,
  request_key text NOT NULL,
  fingerprint text NOT NULL,
  order_type text NOT NULL CHECK (order_type IN ('market','pending')),
  side text NOT NULL CHECK (side IN ('buy','sell')),
  lots numeric NOT NULL CHECK (lots > 0),
  requested_price numeric NOT NULL CHECK (requested_price > 0),
  requested_quote_id uuid NOT NULL,
  quote_id uuid REFERENCES vexel.broker_quotes,
  displayed_price numeric,
  pricing_policy_id uuid REFERENCES vexel.price_approvals,
  status text NOT NULL CHECK (status = 'rejected'),
  reason text NOT NULL CHECK (reason IN ('account_restricted','quote_unavailable','execution_policy_unavailable')),
  correlation_id uuid NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (actor_id,account_id,request_key)
);
CREATE INDEX order_decisions_history ON vexel.order_decisions (account_id,decided_at DESC,id DESC);
CREATE TRIGGER immutable_order_decisions BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.order_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

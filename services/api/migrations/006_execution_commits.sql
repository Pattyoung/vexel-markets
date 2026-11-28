ALTER TABLE vexel.order_decisions DROP CONSTRAINT order_decisions_status_check;
ALTER TABLE vexel.order_decisions DROP CONSTRAINT order_decisions_reason_check;
ALTER TABLE vexel.order_decisions ADD CONSTRAINT order_decision_outcome CHECK (
  (status='rejected' AND reason IN ('account_restricted','quote_unavailable','execution_policy_unavailable',
    'requested_price_unavailable','invalid_position','risk_rejected'))
  OR (status='filled' AND reason='committed_execution')
);

CREATE TABLE vexel.execution_fills (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES vexel.order_decisions,
  position_id uuid NOT NULL,
  position_version integer NOT NULL CHECK (position_version > 0),
  contract_version uuid NOT NULL,
  execution_policy_version uuid NOT NULL,
  entitlement_version uuid NOT NULL,
  quote_id uuid NOT NULL REFERENCES vexel.broker_quotes,
  price numeric NOT NULL CHECK (price > 0),
  delta_lots numeric NOT NULL CHECK (delta_lots <> 0),
  remaining_lots numeric NOT NULL,
  remaining_margin numeric NOT NULL CHECK (remaining_margin >= 0 AND (remaining_lots <> 0 OR remaining_margin = 0)),
  realized_pnl numeric NOT NULL CHECK (abs(realized_pnl) < 10000000000000000 AND scale(realized_pnl) <= 2),
  executed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (position_id,position_version)
);
CREATE TABLE vexel.trade_journals (
  execution_id uuid NOT NULL REFERENCES vexel.execution_fills,
  book text NOT NULL CHECK (book IN ('customer','broker')),
  currency text NOT NULL CHECK (currency='USD'),
  debit_code text NOT NULL CHECK (length(debit_code) BETWEEN 1 AND 100),
  credit_code text NOT NULL CHECK (credit_code <> debit_code AND length(credit_code) BETWEEN 1 AND 100),
  amount vexel.amount NOT NULL,
  PRIMARY KEY (execution_id,book)
);
CREATE TABLE vexel.execution_outbox (
  event_id uuid PRIMARY KEY REFERENCES vexel.execution_fills,
  kind text NOT NULL CHECK (kind='trade.executed.v1'),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_fills BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.execution_fills
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_trade_journals BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.trade_journals
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_execution_outbox BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.execution_outbox
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE VIEW vexel.execution_positions AS
SELECT DISTINCT ON (f.position_id) f.*,o.account_id,o.instrument_id
FROM vexel.execution_fills f JOIN vexel.order_decisions o ON o.id=f.order_id
ORDER BY f.position_id,f.position_version DESC;

CREATE VIEW vexel.trade_account_totals AS
SELECT a.id AS account_id,
  coalesce((SELECT sum(CASE WHEN j.credit_code='virtual_liability' THEN j.amount ELSE -j.amount END)
    FROM vexel.trade_journals j JOIN vexel.execution_fills f ON f.id=j.execution_id
    JOIN vexel.order_decisions o ON o.id=f.order_id WHERE o.account_id=a.id AND j.book='customer'),0) AS realized_pnl,
  coalesce((SELECT sum(p.remaining_margin) FROM vexel.execution_positions p WHERE p.account_id=a.id),0) AS used_margin
FROM vexel.trading_accounts a;

CREATE OR REPLACE VIEW vexel.account_balances AS
SELECT a.trading_account_id AS account_id, a.currency,
       coalesce(sum(CASE WHEN e.side = 'credit' THEN e.amount ELSE -e.amount END),0) + t.realized_pnl AS balance
FROM vexel.ledger_accounts a LEFT JOIN vexel.ledger_entries e ON e.ledger_account_id = a.id
JOIN vexel.trade_account_totals t ON t.account_id=a.trading_account_id
WHERE a.book = 'customer' AND a.code = 'virtual_liability'
GROUP BY a.trading_account_id,a.currency,t.realized_pnl;

CREATE FUNCTION vexel.require_execution_bundle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o vexel.order_decisions%ROWTYPE;
  f vexel.execution_fills%ROWTYPE;
  id_to_check uuid;
BEGIN
  IF TG_TABLE_NAME = 'order_decisions' THEN id_to_check := NEW.id;
  ELSIF TG_TABLE_NAME = 'trade_journals' THEN
    SELECT order_id INTO STRICT id_to_check FROM vexel.execution_fills WHERE id=NEW.execution_id;
  ELSE id_to_check := NEW.order_id;
  END IF;
  SELECT * INTO STRICT o FROM vexel.order_decisions WHERE id=id_to_check;
  SELECT * INTO f FROM vexel.execution_fills WHERE order_id=o.id;
  IF o.status='rejected' AND f.id IS NULL THEN RETURN NULL; END IF;
  IF o.status <> 'filled' OR f.id IS NULL OR o.quote_id IS DISTINCT FROM f.quote_id
    OR o.requested_price <> f.price OR o.displayed_price IS DISTINCT FROM f.price
    OR f.delta_lots <> (CASE WHEN o.side='buy' THEN o.lots ELSE -o.lots END)
    OR NOT EXISTS (SELECT 1 FROM vexel.broker_quotes q WHERE q.id=f.quote_id AND q.instrument_id=o.instrument_id
       AND q.policy_id=o.pricing_policy_id AND f.executed_at<q.valid_until
       AND f.price=(CASE WHEN o.side='buy' THEN q.ask ELSE q.bid END))
    OR NOT EXISTS (SELECT 1 FROM vexel.dealing_allocations a WHERE a.execution_id=f.id AND a.allocation_no=1
       AND a.position_id=f.position_id AND a.position_version=f.position_version AND a.account_id=o.account_id
       AND a.instrument_id=o.instrument_id AND a.quote_id=f.quote_id AND a.contract_version=f.contract_version
       AND a.delta_lots=f.delta_lots AND a.position_lots=f.remaining_lots)
    OR (SELECT count(*) FROM vexel.trade_journals j WHERE j.execution_id=f.id) <> (CASE WHEN f.realized_pnl=0 THEN 0 ELSE 2 END)
    OR EXISTS (SELECT 1 FROM vexel.trade_journals j WHERE j.execution_id=f.id AND (j.amount<>abs(f.realized_pnl)
       OR (j.book='customer' AND (CASE WHEN f.realized_pnl>0 THEN j.credit_code ELSE j.debit_code END)<>'virtual_liability')))
    OR NOT EXISTS (SELECT 1 FROM vexel.execution_outbox e WHERE e.event_id=f.id)
    OR NOT EXISTS (SELECT 1 FROM vexel.audit_events e WHERE e.target_id=f.id AND e.target_type='execution'
       AND e.action='trade.executed' AND e.actor_id=o.actor_id AND e.correlation_id=o.correlation_id)
  THEN RAISE EXCEPTION 'Incomplete or inconsistent execution bundle' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER execution_order_bundle AFTER INSERT ON vexel.order_decisions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION vexel.require_execution_bundle();
CREATE CONSTRAINT TRIGGER execution_fill_bundle AFTER INSERT ON vexel.execution_fills DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION vexel.require_execution_bundle();
CREATE CONSTRAINT TRIGGER execution_journal_bundle AFTER INSERT ON vexel.trade_journals DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION vexel.require_execution_bundle();

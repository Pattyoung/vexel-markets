ALTER DOMAIN vexel.amount DROP CONSTRAINT amount_check;
ALTER DOMAIN vexel.amount ADD CONSTRAINT amount_check
  CHECK (VALUE>0 AND VALUE<10000000000000000 AND scale(VALUE)<=12);

ALTER TABLE vexel.finance_versions DROP CONSTRAINT finance_versions_kind_check;
ALTER TABLE vexel.finance_versions ADD CONSTRAINT finance_versions_kind_check
  CHECK(kind IN ('currency','conversion','entitlement','correction','chart','commission','financing','residual'));

CREATE TABLE vexel.trade_charges (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel.trading_accounts,
  execution_id uuid REFERENCES vexel.execution_fills,
  position_id uuid NOT NULL,
  chart_id uuid NOT NULL REFERENCES vexel.finance_versions,
  rule_id uuid NOT NULL REFERENCES vexel.finance_versions,
  kind text NOT NULL CHECK(kind IN ('commission','financing')),
  rollover_at timestamptz,
  account_currency text NOT NULL,
  account_delta numeric NOT NULL CHECK(abs(account_delta)<1e24 AND scale(account_delta)<=12),
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account_id,account_currency) REFERENCES vexel.trading_accounts(id,currency),
  CHECK ((kind='commission' AND execution_id IS NOT NULL AND rollover_at IS NULL)
    OR (kind='financing' AND execution_id IS NULL AND rollover_at IS NOT NULL)),
  UNIQUE(execution_id,kind),
  UNIQUE(position_id,rollover_at)
);
CREATE TABLE vexel.charge_journals (
  charge_id uuid NOT NULL REFERENCES vexel.trade_charges,
  leg text NOT NULL CHECK(leg IN ('account','original','functional')),
  book text NOT NULL CHECK(book IN ('customer','broker')),
  currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
  debit text NOT NULL,
  credit text NOT NULL CHECK(credit<>debit),
  amount numeric NOT NULL CHECK(amount>0 AND amount<1e24 AND scale(amount)<=12),
  PRIMARY KEY(charge_id,leg)
);
ALTER TABLE vexel.execution_fills ADD COLUMN commission_required boolean NOT NULL DEFAULT false;

CREATE TRIGGER immutable_trade_charges BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.trade_charges
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_charge_journals BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.charge_journals
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE VIEW vexel.charge_journal_exceptions AS
SELECT c.id,v.leg FROM vexel.trade_charges c
CROSS JOIN LATERAL (VALUES
 ('account','customer',c.account_currency,c.account_delta,
   CASE WHEN (c.evidence->>'raw')::numeric>=0 THEN c.evidence->>'customerClearing' ELSE c.evidence->>'customerLiability' END,
   CASE WHEN (c.evidence->>'raw')::numeric>=0 THEN c.evidence->>'customerLiability' ELSE c.evidence->>'customerClearing' END),
 ('original','broker',c.evidence->'original'->>'to',(c.evidence->'original'->>'amount')::numeric,
   CASE WHEN (c.evidence->>'raw')::numeric>=0 THEN c.evidence->>'brokerIncome' ELSE c.evidence->>'brokerClearing' END,
   CASE WHEN (c.evidence->>'raw')::numeric>=0 THEN c.evidence->>'brokerClearing' ELSE c.evidence->>'brokerIncome' END),
 ('functional','broker',c.evidence->'functional'->>'to',(c.evidence->'functional'->>'amount')::numeric,
   CASE WHEN (c.evidence->>'raw')::numeric>=0 THEN c.evidence->>'brokerFunctional' ELSE c.evidence->>'brokerClearing' END,
   CASE WHEN (c.evidence->>'raw')::numeric>=0 THEN c.evidence->>'brokerClearing' ELSE c.evidence->>'brokerFunctional' END)
) v(leg,book,currency,delta,debit,credit)
LEFT JOIN vexel.charge_journals j ON j.charge_id=c.id AND j.leg=v.leg
WHERE v.delta IS NULL OR (v.delta=0 AND j.charge_id IS NOT NULL)
   OR (v.delta<>0 AND (j.amount IS DISTINCT FROM abs(v.delta) OR j.currency IS DISTINCT FROM v.currency
     OR j.book IS DISTINCT FROM v.book OR j.debit IS DISTINCT FROM v.debit OR j.credit IS DISTINCT FROM v.credit));

CREATE FUNCTION vexel.require_charge_bundle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cid uuid; eid uuid;
BEGIN
  IF TG_TABLE_NAME='execution_fills' THEN
    eid:=NEW.id;
    IF NEW.commission_required<>(EXISTS (SELECT 1 FROM vexel.trade_charges WHERE execution_id=eid))
    THEN RAISE EXCEPTION 'Commission event does not match execution' USING ERRCODE='23514'; END IF;
    RETURN NULL;
  ELSIF TG_TABLE_NAME='charge_journals' THEN cid:=NEW.charge_id;
  ELSE cid:=NEW.id;
  END IF;
  IF EXISTS (SELECT 1 FROM vexel.charge_journal_exceptions WHERE id=cid)
    OR EXISTS (SELECT 1 FROM vexel.trade_charges c JOIN vexel.execution_fills f ON f.id=c.execution_id
      JOIN vexel.order_decisions o ON o.id=f.order_id WHERE c.id=cid
      AND (NOT f.commission_required OR c.account_id<>o.account_id OR c.position_id<>f.position_id))
  THEN RAISE EXCEPTION 'Incomplete or inconsistent charge journals' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER fill_commission_bundle AFTER INSERT ON vexel.execution_fills DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_charge_bundle();
CREATE CONSTRAINT TRIGGER charge_bundle AFTER INSERT ON vexel.trade_charges DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_charge_bundle();
CREATE CONSTRAINT TRIGGER charge_journal_bundle AFTER INSERT ON vexel.charge_journals DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_charge_bundle();

CREATE OR REPLACE VIEW vexel.account_balances AS
SELECT a.trading_account_id AS account_id,a.currency,
    coalesce(sum(CASE WHEN e.side='credit' THEN e.amount ELSE -e.amount END),0)+t.realized_pnl
    +coalesce((SELECT sum(CASE WHEN j.credit=c.evidence->>'customerLiability' THEN j.amount ELSE -j.amount END)
      FROM vexel.trade_charges c JOIN vexel.charge_journals j ON j.charge_id=c.id AND j.leg='account'
      WHERE c.account_id=a.trading_account_id),0) AS balance
FROM vexel.ledger_accounts a LEFT JOIN vexel.ledger_entries e ON e.ledger_account_id=a.id
JOIN vexel.trade_account_totals t ON t.account_id=a.trading_account_id
WHERE a.book='customer' AND a.code='virtual_liability'
GROUP BY a.trading_account_id,a.currency,t.realized_pnl;


CREATE VIEW vexel.charge_calculation_exceptions AS
WITH facts AS (
  SELECT c.*,r.terms AS rule,o.lots,o.side,o.requested_price,f.price,f.position_version,
    p.remaining_lots,p.price AS first_price,s.terms AS specification,
    EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(r.terms->'windows','[]')) w
      WHERE (w->>'at')::timestamptz=c.rollover_at AND w->>'multiplier'=c.evidence->'input'->>'multiplier') AS scheduled
  FROM vexel.trade_charges c JOIN vexel.finance_versions r ON r.id=c.rule_id
  LEFT JOIN vexel.execution_fills f ON f.id=c.execution_id
  LEFT JOIN vexel.order_decisions o ON o.id=f.order_id
  LEFT JOIN LATERAL (
    SELECT x.remaining_lots,x.contract_version,opening.price
    FROM vexel.execution_fills x JOIN vexel.execution_fills opening ON
      opening.position_id=x.position_id AND opening.position_version=1
    WHERE x.position_id=c.position_id AND x.executed_at<=c.rollover_at
    ORDER BY x.position_version DESC LIMIT 1
  ) p ON c.kind='financing'
  LEFT JOIN vexel.trading_versions s ON s.id=coalesce(f.contract_version,p.contract_version)
), calculations AS (
  SELECT *,CASE kind
    WHEN 'commission' THEN CASE WHEN rule->>'chargeOn'='both'
      OR rule->>'chargeOn'=CASE WHEN position_version=1 THEN 'open' ELSE 'close' END
      THEN -greatest((rule->>'minimum')::numeric,CASE rule->>'method'
        WHEN 'per_side' THEN (rule->>'rate')::numeric
        WHEN 'percentage' THEN lots*price*(specification->>'contractSize')::numeric*(rule->>'rate')::numeric*0.01
        ELSE lots*(rule->>'rate')::numeric END) ELSE 0 END
    WHEN 'financing' THEN CASE WHEN scheduled THEN
      abs(remaining_lots)*(CASE WHEN remaining_lots<0 THEN rule->>'shortRate' ELSE rule->>'longRate' END)::numeric
      *(evidence->'input'->>'multiplier')::numeric * CASE rule->>'method'
        WHEN 'points' THEN (specification->>'tickValue')::numeric
        WHEN 'percentage' THEN first_price*(specification->>'contractSize')::numeric*0.01 ELSE 1 END END
  END AS expected
  FROM facts
)
SELECT id,execution_id,position_id,kind,expected,(evidence->>'raw')::numeric AS posted
FROM calculations WHERE expected IS DISTINCT FROM (evidence->>'raw')::numeric;

CREATE OR REPLACE FUNCTION vexel.guard_currency_use() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='operations' THEN
    IF NEW.currency='USD' AND scale(trim_scale(NEW.amount))<=2 AND NOT EXISTS (
      SELECT 1 FROM vexel.effective_finance_versions v WHERE v.kind='currency' AND v.scope='USD'
    ) THEN RETURN NEW; END IF;
    IF NOT EXISTS (SELECT 1 FROM vexel.effective_finance_versions v WHERE v.kind='currency' AND v.scope=NEW.currency
      AND (NEW.currency='USD' OR v.terms->'virtualFunding'='true'::jsonb)
      AND CASE WHEN v.terms->>'minorUnits' ~ '^([0-9]|1[0-2])$'
        THEN scale(trim_scale(NEW.amount))<=(v.terms->>'minorUnits')::integer ELSE false END)
    THEN RAISE EXCEPTION 'Currency is unavailable for virtual funding' USING ERRCODE='23514'; END IF;
  ELSIF NEW.currency<>'USD' AND NOT EXISTS (
    SELECT 1 FROM vexel.effective_finance_versions v WHERE v.kind='currency' AND v.scope=NEW.currency
  ) THEN RAISE EXCEPTION 'Trading account currency is unavailable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;


CREATE TABLE vexel.rounding_batches (
  id uuid PRIMARY KEY,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  rule_id uuid NOT NULL REFERENCES vexel.finance_versions,
  chart_id uuid NOT NULL REFERENCES vexel.finance_versions,
  currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
  currency_version uuid NOT NULL REFERENCES vexel.finance_versions,
  amount numeric NOT NULL CHECK(abs(amount)<1e24 AND scale(amount)<=12),
  numerator numeric NOT NULL,
  denominator numeric NOT NULL CHECK(denominator>0),
  carry_numerator numeric NOT NULL,
  carry_denominator numeric NOT NULL CHECK(carry_denominator>0),
  debit text NOT NULL,
  credit text NOT NULL CHECK(debit<>credit),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (numerator*carry_denominator-amount*denominator*carry_denominator=carry_numerator*denominator)
);
CREATE TABLE vexel.rounding_inputs (
  batch_id uuid NOT NULL REFERENCES vexel.rounding_batches,
  charge_id uuid PRIMARY KEY REFERENCES vexel.trade_charges
);
CREATE TRIGGER immutable_rounding_batches BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.rounding_batches
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_rounding_inputs BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.rounding_inputs
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

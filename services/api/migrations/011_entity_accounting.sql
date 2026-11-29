ALTER TABLE vexel.finance_versions DROP CONSTRAINT finance_versions_kind_check;
ALTER TABLE vexel.finance_versions ADD CONSTRAINT finance_versions_kind_check
  CHECK(kind IN ('currency','conversion','entitlement','correction','chart','commission','financing','residual','accounting_assignment','payment_entitlement','rollover_runner','charge_correction'));

CREATE TABLE vexel.accounting_assignments (
  account_id uuid PRIMARY KEY REFERENCES vexel.trading_accounts,
  authority_id uuid UNIQUE NOT NULL REFERENCES vexel.finance_activations(version_id),
  entity text NOT NULL,
  account_type text NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE vexel.payment_evidence (
  id uuid PRIMARY KEY,
  entitlement_id uuid NOT NULL REFERENCES vexel.finance_versions,
  provider text NOT NULL,
  provider_transaction text NOT NULL,
  network text,
  blockchain_transaction text,
  account_id uuid NOT NULL REFERENCES vexel.accounting_assignments,
  direction text NOT NULL CHECK (direction IN ('deposit','withdrawal')),
  currency text NOT NULL,
  amount vexel.amount NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  evidence jsonb NOT NULL,
  UNIQUE(provider,provider_transaction),
  CHECK ((network IS NULL)=(blockchain_transaction IS NULL))
);
CREATE TABLE vexel.payment_consumptions (
  payment_id uuid PRIMARY KEY REFERENCES vexel.payment_evidence,
  operation_id uuid UNIQUE NOT NULL REFERENCES vexel.operations
);
CREATE TABLE vexel.entity_journals (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity text NOT NULL,
  chart_id uuid NOT NULL REFERENCES vexel.finance_versions,
  event_type text NOT NULL,
  event_id uuid NOT NULL,
  leg text NOT NULL,
  book text NOT NULL CHECK (book IN ('customer','broker','functional')),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  effective_at timestamptz NOT NULL,
  debit_code text NOT NULL,
  credit_code text NOT NULL,
  debit_account uuid REFERENCES vexel.accounting_assignments,
  credit_account uuid REFERENCES vexel.accounting_assignments,
  amount numeric NOT NULL CHECK(amount>0 AND amount<1e24 AND scale(amount)<=12),
  source jsonb NOT NULL CHECK(jsonb_typeof(source)='object'),
  UNIQUE(event_type,event_id,leg),
  CHECK (debit_code<>credit_code OR debit_account IS DISTINCT FROM credit_account),
  CHECK (book='customer' OR (debit_account IS NULL AND credit_account IS NULL))
);
CREATE INDEX entity_journals_period ON vexel.entity_journals(entity,effective_at,id);

CREATE FUNCTION vexel.assign_entity_on_activation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v vexel.finance_versions%ROWTYPE; target uuid;
BEGIN
  SELECT * INTO STRICT v FROM vexel.finance_versions WHERE id=NEW.version_id;
  IF v.kind<>'accounting_assignment' THEN RETURN NEW; END IF;
  target:=v.scope::uuid;
  PERFORM 1 FROM vexel.trading_accounts WHERE id=target FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM vexel.operations WHERE source_id=target OR destination_id=target)
    OR EXISTS (SELECT 1 FROM vexel.order_decisions WHERE account_id=target AND status='filled')
    OR v.starts_at>NEW.activated_at OR v.ends_at<=NEW.activated_at
    OR coalesce(v.terms->>'entity','') !~ '^[a-z][a-z0-9_-]{1,79}$'
    OR coalesce(v.terms->>'accountType','') !~ '^[a-z][a-z0-9_-]{1,39}$'
    OR NOT EXISTS (SELECT 1 FROM vexel.effective_finance_versions c
      WHERE c.kind='chart' AND c.scope=v.terms->>'entity')
  THEN RAISE EXCEPTION 'Accounting assignment requires a new account and an approved chart' USING ERRCODE='23514'; END IF;
  INSERT INTO vexel.accounting_assignments(account_id,authority_id,entity,account_type)
  VALUES(target,NEW.version_id,v.terms->>'entity',v.terms->>'accountType');
  RETURN NEW;
END;
$$;
CREATE TRIGGER assign_entity AFTER INSERT ON vexel.finance_activations
FOR EACH ROW EXECUTE FUNCTION vexel.assign_entity_on_activation();

CREATE FUNCTION vexel.require_entity_journal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel.finance_versions v JOIN vexel.finance_activations a ON a.version_id=v.id
    WHERE v.id=NEW.chart_id AND v.kind='chart' AND v.scope=NEW.entity
      AND v.starts_at<=NEW.effective_at AND NEW.effective_at<v.ends_at AND a.activated_at<=NEW.effective_at
      AND EXISTS (SELECT 1 FROM jsonb_each_text(v.terms) t WHERE t.value=NEW.debit_code AND t.key<>'functionalCurrency')
      AND EXISTS (SELECT 1 FROM jsonb_each_text(v.terms) t WHERE t.value=NEW.credit_code AND t.key<>'functionalCurrency'))
  OR EXISTS (SELECT 1 FROM vexel.accounting_assignments a JOIN vexel.trading_accounts t ON t.id=a.account_id
    WHERE a.account_id IN (NEW.debit_account,NEW.credit_account)
    AND (a.entity<>NEW.entity OR t.currency<>NEW.currency OR a.assigned_at>NEW.effective_at))
  THEN RAISE EXCEPTION 'Posting is outside approved chart or account scope' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER governed_entity_journal BEFORE INSERT ON vexel.entity_journals
FOR EACH ROW EXECUTE FUNCTION vexel.require_entity_journal();

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['entity_journals','accounting_assignments','payment_evidence','payment_consumptions']
  LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.%I FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change()',relation);
  END LOOP;
END;
$$;

CREATE VIEW vexel.entity_ledger_lines AS
SELECT j.id,j.entity,j.chart_id,j.event_type,j.event_id,j.leg,j.book,j.currency,j.effective_at,
  l.side,l.code,l.account_id,j.amount,j.source
FROM vexel.entity_journals j CROSS JOIN LATERAL (VALUES
  ('debit',j.debit_code,j.debit_account),('credit',j.credit_code,j.credit_account)
) l(side,code,account_id);

CREATE VIEW vexel.entity_cash_exceptions AS
SELECT o.id AS operation_id,CASE
  WHEN x.id IS NULL AND o.kind<>'transfer' THEN 'payment_evidence_missing'
  WHEN x.id IS NOT NULL AND (x.direction<>o.kind OR x.currency<>o.currency OR x.amount<>o.amount
    OR x.account_id<>coalesce(o.source_id,o.destination_id)) THEN 'payment_evidence_mismatch'
  WHEN j.id IS NULL THEN 'customer_journal_missing'
  WHEN j.amount<>o.amount OR j.currency<>o.currency
    OR j.debit_account IS DISTINCT FROM o.source_id OR j.credit_account IS DISTINCT FROM o.destination_id
    THEN 'customer_journal_mismatch'
  WHEN o.kind<>'transfer' AND b.id IS NULL THEN 'broker_clearing_missing'
  WHEN b.id IS NOT NULL AND (b.amount<>o.amount OR b.currency<>o.currency OR b.entity<>j.entity)
    THEN 'broker_clearing_mismatch'
  END AS reason
FROM vexel.operations o
JOIN vexel.accounting_assignments a ON a.account_id=coalesce(o.source_id,o.destination_id)
LEFT JOIN vexel.payment_consumptions c ON c.operation_id=o.id
LEFT JOIN vexel.payment_evidence x ON x.id=c.payment_id
LEFT JOIN vexel.entity_journals j ON j.event_type='cash' AND j.event_id=o.id AND j.leg='customer'
LEFT JOIN vexel.entity_journals b ON b.event_type='cash' AND b.event_id=o.id AND b.leg='broker';

CREATE FUNCTION vexel.require_entity_cash() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM vexel.entity_cash_exceptions WHERE operation_id=NEW.id AND reason IS NOT NULL)
  THEN RAISE EXCEPTION 'Cash operation lacks matching entity posting or payment evidence' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER entity_cash_bundle AFTER INSERT ON vexel.operations DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_entity_cash();


CREATE FUNCTION vexel.post_entity_pair(
  anchor uuid, event_kind text, event uuid, journal_leg text, journal_book text, journal_currency text,
  at_time timestamptz, debit_role text, credit_role text, debitor uuid, creditor uuid, quantity numeric, fact jsonb
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE assigned vexel.accounting_assignments%ROWTYPE; chart vexel.finance_versions%ROWTYPE;
BEGIN
  SELECT * INTO assigned FROM vexel.accounting_assignments WHERE account_id=anchor;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT v.* INTO STRICT chart FROM vexel.finance_versions v JOIN vexel.finance_activations a ON a.version_id=v.id
  WHERE v.kind='chart' AND v.scope=assigned.entity AND v.starts_at<=at_time AND v.ends_at>at_time AND a.activated_at<=at_time;
  IF journal_book='functional' AND chart.terms->>'functionalCurrency' IS DISTINCT FROM journal_currency
  THEN RAISE EXCEPTION 'Functional currency differs from chart' USING ERRCODE='23514'; END IF;
  INSERT INTO vexel.entity_journals (entity,chart_id,event_type,event_id,leg,book,currency,effective_at,
    debit_code,credit_code,debit_account,credit_account,amount,source)
  VALUES (assigned.entity,chart.id,event_kind,event,journal_leg,journal_book,journal_currency,at_time,
    chart.terms->>debit_role,chart.terms->>credit_role,debitor,creditor,quantity,
    fact || jsonb_build_object('accountingAuthorityId',assigned.authority_id,'accountType',assigned.account_type));
END;
$$;

CREATE FUNCTION vexel.route_entity_financial_pair() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  anchor uuid; at_time timestamptz; occurrence uuid; original_id uuid; leg_name text; ccy text; quantity numeric;
  event_kind text; charge_kind text; credit_customer boolean; original_profit numeric; category text;
  debit_role text; credit_role text; journal_book text; fact jsonb; trading uuid; fees_are_assigned boolean;
BEGIN
  IF TG_TABLE_NAME='charge_journals' THEN
    SELECT account_id,coalesce(rollover_at,created_at),kind,(evidence->>'raw')::numeric>=0,
      rule_id, (SELECT terms->>'category' FROM vexel.finance_versions WHERE id=rule_id)
    INTO STRICT anchor,at_time,charge_kind,credit_customer,original_id,category
    FROM vexel.trade_charges WHERE id=NEW.charge_id;
    event_kind:=charge_kind; occurrence:=NEW.charge_id;
    IF charge_kind='commission' THEN debit_role:='commission';
    ELSIF category='swap' THEN debit_role:=CASE WHEN credit_customer THEN 'swapExpense' ELSE 'swapIncome' END;
    ELSE debit_role:=CASE WHEN credit_customer THEN 'financingExpense' ELSE 'financingIncome' END; END IF;
    fact:=jsonb_build_object('chargeId',occurrence,'policyId',original_id);
  ELSE
    IF TG_TABLE_NAME='fx_journals' THEN
      occurrence:=NEW.execution_id; original_id:=occurrence; event_kind:='trade_fx';
    ELSE
      occurrence:=NEW.correction_id;
      SELECT execution_id INTO STRICT original_id FROM vexel.fx_corrections WHERE id=occurrence;
      event_kind:='trade_fx_'||NEW.phase;
    END IF;
    SELECT o.account_id,f.executed_at,CASE NEW.leg WHEN 'original' THEN s.original_profit WHEN 'functional' THEN s.functional_profit ELSE s.account_profit END INTO STRICT anchor,at_time,original_profit
    FROM vexel.execution_fills f JOIN vexel.order_decisions o ON o.id=f.order_id
    JOIN vexel.fx_settlements s ON s.execution_id=f.id WHERE f.id=original_id;
    IF TG_TABLE_NAME='fx_correction_journals' THEN
      SELECT created_at INTO STRICT at_time FROM vexel.fx_corrections WHERE id=occurrence;
      IF NEW.phase='replacement' THEN SELECT CASE NEW.leg WHEN 'original' THEN fx.original_profit WHEN 'functional' THEN fx.functional_profit ELSE fx.account_profit END
        INTO STRICT original_profit FROM vexel.fx_corrections fx WHERE id=occurrence;
      ELSE original_profit:=-original_profit; END IF;
    END IF;
    credit_customer:=CASE WHEN NEW.leg='account' THEN coalesce(to_jsonb(NEW)->>'credit_code',to_jsonb(NEW)->>'credit')='virtual_liability'
      ELSE original_profit>=0 END;
    debit_role:='dealingProfit';
    fact:=jsonb_build_object('executionId',original_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vexel.accounting_assignments WHERE account_id=anchor) THEN RETURN NEW; END IF;
  leg_name:=NEW.leg; ccy:=NEW.currency; quantity:=NEW.amount;
  credit_role:='fxClearing';
  IF leg_name='account' THEN
    journal_book:='customer'; debit_role:='customerClearing'; credit_role:='customerTrading';
  ELSIF leg_name='functional' THEN journal_book:='functional'; debit_role:='functionalReporting';
  ELSE journal_book:='broker'; END IF;
  IF credit_customer THEN
    PERFORM vexel.post_entity_pair(anchor,event_kind,occurrence,leg_name,journal_book,ccy,at_time,
      debit_role,credit_role,NULL,CASE WHEN leg_name='account' THEN anchor END,quantity,fact);
  ELSE
    PERFORM vexel.post_entity_pair(anchor,event_kind,occurrence,leg_name,journal_book,ccy,at_time,
      credit_role,debit_role,CASE WHEN leg_name='account' THEN anchor END,NULL,quantity,fact);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER entity_charge_pair AFTER INSERT ON vexel.charge_journals FOR EACH ROW EXECUTE FUNCTION vexel.route_entity_financial_pair();
CREATE TRIGGER entity_trade_pair AFTER INSERT ON vexel.fx_journals FOR EACH ROW EXECUTE FUNCTION vexel.route_entity_financial_pair();
CREATE TRIGGER entity_trade_correction_pair AFTER INSERT ON vexel.fx_correction_journals FOR EACH ROW EXECUTE FUNCTION vexel.route_entity_financial_pair();

CREATE FUNCTION vexel.require_assigned_fx() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW.fx_settlement_required AND EXISTS (
    SELECT 1 FROM vexel.order_decisions o JOIN vexel.accounting_assignments a ON a.account_id=o.account_id WHERE o.id=NEW.order_id
  ) THEN RAISE EXCEPTION 'Assigned account requires governed settlement' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER assigned_fx_required BEFORE INSERT ON vexel.execution_fills FOR EACH ROW EXECUTE FUNCTION vexel.require_assigned_fx();

CREATE VIEW vexel.entity_trial_balance AS
SELECT entity,book,currency,code,sum(amount) FILTER (WHERE side='debit') AS debits,
  sum(amount) FILTER (WHERE side='credit') AS credits,
  sum(CASE WHEN side='debit' THEN amount ELSE -amount END) AS net_debit
FROM vexel.entity_ledger_lines GROUP BY entity,book,currency,code;
CREATE VIEW vexel.entity_balance_exceptions AS
SELECT a.account_id,a.entity,b.currency,b.balance AS projected,
  coalesce((SELECT sum(CASE WHEN l.side='credit' THEN l.amount ELSE -l.amount END)
    FROM vexel.entity_ledger_lines l WHERE l.account_id=a.account_id AND l.book='customer'),0) AS reconstructed
FROM vexel.accounting_assignments a JOIN vexel.account_balances b ON b.account_id=a.account_id;


CREATE VIEW vexel.effective_account_balances AS
SELECT b.account_id,b.currency,CASE WHEN a.account_id IS NULL THEN b.balance ELSE
  coalesce((SELECT sum(CASE WHEN l.side='credit' THEN l.amount ELSE -l.amount END)
    FROM vexel.entity_ledger_lines l WHERE l.account_id=a.account_id AND l.book='customer'),0) END AS balance
FROM vexel.account_balances b LEFT JOIN vexel.accounting_assignments a ON a.account_id=b.account_id;
CREATE FUNCTION vexel.route_entity_rounding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE anchor uuid; entity_scope text;
BEGIN
  IF NEW.amount=0 THEN RETURN NEW; END IF;
  SELECT scope INTO STRICT entity_scope FROM vexel.finance_versions WHERE id=NEW.chart_id;
  SELECT account_id INTO anchor FROM vexel.accounting_assignments WHERE entity=entity_scope ORDER BY account_id LIMIT 1;
  IF anchor IS NULL THEN RETURN NEW; END IF;
  PERFORM vexel.post_entity_pair(anchor,'rounding',NEW.id,'broker','broker',NEW.currency,NEW.created_at,
    CASE WHEN NEW.amount>0 THEN 'rounding' ELSE 'fxClearing' END,CASE WHEN NEW.amount>0 THEN 'fxClearing' ELSE 'rounding' END,
    NULL,NULL,abs(NEW.amount),jsonb_build_object('batchId',NEW.id,'policyId',NEW.rule_id));
  RETURN NEW;
END;
$$;
CREATE TRIGGER entity_rounding_pair AFTER INSERT ON vexel.rounding_batches FOR EACH ROW EXECUTE FUNCTION vexel.route_entity_rounding();


CREATE TABLE vexel.rollover_alerts (
  rule_id uuid NOT NULL REFERENCES vexel.finance_versions,
  position_id uuid NOT NULL,
  cutoff timestamptz NOT NULL,
  reason text NOT NULL CHECK(reason IN ('inputs_unavailable','processing_failed','window_expired')),
  first_seen timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(rule_id,position_id,cutoff,reason)
);
CREATE TRIGGER immutable_rollover_alerts BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.rollover_alerts
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();


CREATE TABLE vexel.charge_corrections (
  id uuid PRIMARY KEY REFERENCES vexel.finance_activations(version_id),
  charge_id uuid NOT NULL UNIQUE REFERENCES vexel.trade_charges,
  replacement_delta numeric NOT NULL,
  replacement jsonb NOT NULL,
  effective_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_charge_corrections BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.charge_corrections
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE VIEW vexel.charge_correction_pair_exceptions AS
SELECT r.id AS correction_id,o.leg,'reversal_mismatch'::text AS reason
FROM vexel.charge_corrections r JOIN vexel.trade_charges c ON c.id=r.charge_id
JOIN vexel.entity_journals o ON o.event_type=c.kind AND o.event_id=c.id
LEFT JOIN vexel.entity_journals j ON j.event_type='charge_reversal' AND j.event_id=r.id AND j.leg=o.leg
WHERE j.amount IS DISTINCT FROM o.amount OR j.debit_code IS DISTINCT FROM o.credit_code OR j.credit_code IS DISTINCT FROM o.debit_code
 OR j.debit_account IS DISTINCT FROM o.credit_account OR j.credit_account IS DISTINCT FROM o.debit_account
 OR j.entity IS DISTINCT FROM o.entity OR j.book IS DISTINCT FROM o.book OR j.currency IS DISTINCT FROM o.currency
UNION ALL
SELECT r.id,v.leg,'replacement_mismatch'
FROM vexel.charge_corrections r CROSS JOIN LATERAL (VALUES
 ('account',r.replacement_delta),('original',(r.replacement->'original'->>'amount')::numeric),
 ('functional',(r.replacement->'functional'->>'amount')::numeric)
) v(leg,delta)
LEFT JOIN vexel.entity_journals j ON j.event_type='charge_replacement' AND j.event_id=r.id AND j.leg=v.leg
WHERE coalesce(j.amount,0) IS DISTINCT FROM abs(v.delta);

CREATE FUNCTION vexel.require_charge_correction_entity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM vexel.charge_correction_pair_exceptions WHERE correction_id=NEW.id)
  OR NOT EXISTS (SELECT 1 FROM vexel.finance_versions a JOIN vexel.trade_charges c ON c.id=NEW.charge_id
    JOIN vexel.accounting_assignments x ON x.account_id=c.account_id
    WHERE a.id=NEW.id AND a.kind='charge_correction' AND a.scope=c.id::text
    AND a.starts_at<=NEW.effective_at AND a.ends_at>NEW.effective_at)
  THEN RAISE EXCEPTION 'Charge correction lacks approved balanced postings' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER entity_charge_correction_bundle AFTER INSERT ON vexel.charge_corrections
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vexel.require_charge_correction_entity();

CREATE VIEW vexel.entity_reconciliation_exceptions AS
SELECT account_id AS source_id,entity,currency,'account_projection_mismatch'::text AS reason,
  (projected + coalesce((SELECT sum(r.replacement_delta-c.account_delta) FROM vexel.charge_corrections r
    JOIN vexel.trade_charges c ON c.id=r.charge_id WHERE c.account_id=b.account_id),0))::text AS expected,
  reconstructed::text AS actual
FROM vexel.entity_balance_exceptions b WHERE projected + coalesce((SELECT sum(r.replacement_delta-c.account_delta)
  FROM vexel.charge_corrections r JOIN vexel.trade_charges c ON c.id=r.charge_id WHERE c.account_id=b.account_id),0) <> reconstructed
UNION ALL
SELECT e.operation_id,a.entity,o.currency,e.reason,o.amount::text,NULL
FROM vexel.entity_cash_exceptions e JOIN vexel.operations o ON o.id=e.operation_id
JOIN vexel.accounting_assignments a ON a.account_id=coalesce(o.source_id,o.destination_id)
WHERE e.reason IS NOT NULL;

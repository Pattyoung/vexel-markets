ALTER TABLE vexel_live.chart_accounts DROP CONSTRAINT chart_accounts_purpose_check;
ALTER TABLE vexel_live.chart_accounts ADD CHECK(purpose IN ('customer_liability','cash_control','dealing','commission',
  'broker_control','financing_income','financing_expense','fx_clearing','fx_gain','fx_loss'));
ALTER TABLE vexel_live.journals DROP CONSTRAINT journals_kind_check;
ALTER TABLE vexel_live.journals ADD CHECK(kind IN ('test_seed','pnl','commission','financing','reversal',
  'functional_pnl','functional_commission','fx_recognition','fx_settlement','fx_realized'));
ALTER TABLE vexel_live.journals DROP CONSTRAINT journals_settlement_account_id_chart_id_entity_currency_fkey;
ALTER TABLE vexel_live.journals DROP COLUMN settlement_account_id;
ALTER TABLE vexel_live.journals ADD COLUMN settlement_account_id uuid GENERATED ALWAYS AS (
  CASE WHEN kind IN ('functional_pnl','functional_commission','fx_recognition','fx_settlement','fx_realized')
    THEN NULL ELSE account_id END) STORED;
ALTER TABLE vexel_live.journals ADD FOREIGN KEY(settlement_account_id,chart_id,entity,currency)
  REFERENCES vexel_live.account_books(account_id,chart_id,entity,currency);
DO $$ DECLARE target text;
BEGIN
  SELECT conname INTO STRICT target FROM pg_constraint WHERE conrelid='vexel_live.journals'::regclass
    AND contype='c' AND pg_get_constraintdef(oid) LIKE '%functional_period_id IS NOT NULL%';
  EXECUTE format('ALTER TABLE vexel_live.journals DROP CONSTRAINT %I',target);
END $$;
ALTER TABLE vexel_live.journals ADD CHECK ((functional_period_id IS NOT NULL)=
  (kind IN ('functional_pnl','functional_commission','fx_recognition','fx_settlement','fx_realized')));

-- Initial staging source: explicitly deferred brokerage commission receivables.
-- The reviewed specification opts in and states the receivable is denominated
-- in the commission currency; mere translation never creates an exposure.
CREATE TABLE vexel_live.fx_exposures (
  id uuid PRIMARY KEY REFERENCES vexel_live.fills,
  source_journal bigint NOT NULL UNIQUE REFERENCES vexel_live.journals,
  account_id uuid NOT NULL REFERENCES vexel_live.accounts,
  specification_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  currency text NOT NULL,
  original numeric NOT NULL CHECK(original>0 AND original<1e24),
  carrying numeric NOT NULL CHECK(carrying>0 AND carrying<1e24),
  recognition jsonb NOT NULL,
  recognized_at timestamptz NOT NULL
);
CREATE TABLE vexel_live.fx_settlement_requests (
  id uuid PRIMARY KEY,
  exposure_id uuid NOT NULL REFERENCES vexel_live.fx_exposures,
  requester uuid NOT NULL REFERENCES vexel_live.identities,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  original numeric NOT NULL CHECK(original>0 AND original<1e24 AND scale(original)<=10),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE vexel_live.fx_settlements (
  id uuid PRIMARY KEY REFERENCES vexel_live.fx_settlement_requests,
  approver uuid NOT NULL REFERENCES vexel_live.identities,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  cutoff timestamptz NOT NULL,
  carrying numeric NOT NULL CHECK(carrying>=0 AND carrying<1e24),
  value numeric NOT NULL CHECK(value>=0 AND value<1e24),
  evidence jsonb NOT NULL
);
CREATE INDEX fx_settlement_exposure ON vexel_live.fx_settlement_requests(exposure_id);

CREATE FUNCTION vexel_live.fx_recognition(fill uuid)
RETURNS TABLE(id uuid,source_journal bigint,account_id uuid,specification_id uuid,currency text,original numeric,
  carrying numeric,recognition jsonb,recognized_at timestamptz) LANGUAGE sql STABLE AS $$
  SELECT f.id,j.id,o.account_id,s.id,fx.evidence->>'sourceCurrency',original.fee,abs((fx.evidence->>'amount')::numeric),fx.evidence,f.fx_at
  FROM vexel_live.fills f JOIN vexel_live.orders o ON o.id=f.order_id
  JOIN vexel_live.trading_versions s ON s.id=f.specification_id
  JOIN vexel_live.journals j ON j.event_id=f.id AND j.kind='functional_commission' AND j.book='broker'
  CROSS JOIN LATERAL (SELECT vexel_live.original_commission(s.terms,abs((o.request->>'lots')::numeric),
    (o.request->>'price')::numeric) AS fee) original
  CROSS JOIN LATERAL (SELECT vexel_live.functional_fx(s.id,-original.fee,s.terms->'commission'->>'currency',f.fx_at) AS evidence) fx
  WHERE f.id=fill AND s.terms->'fx' @> '{"exposure":"deferred_commission_test_receivable_v1"}'
    AND fx.evidence->>'sourceCurrency'<>fx.evidence->>'currency' AND (fx.evidence->>'amount')::numeric<0
    AND vexel_live.fixture_evidence_allowed()
$$;

CREATE FUNCTION vexel_live.fx_allocated_carrying(total numeric,carrying numeric,quantity numeric,digits integer)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  WITH n AS (SELECT power(10::numeric,digits) AS scale)
  SELECT round((div(carrying*quantity*scale,total)+
    CASE WHEN mod(carrying*quantity*scale,total)*2>=total THEN 1 ELSE 0 END)/scale,digits) FROM n
$$;

CREATE FUNCTION vexel_live.fx_settlement_plan(exposure uuid,quantity numeric,previous numeric,as_of timestamptz)
RETURNS TABLE(carrying numeric,value numeric,evidence jsonb) LANGUAGE sql STABLE AS $$
  SELECT vexel_live.fx_allocated_carrying(e.original,e.carrying,previous+quantity,c.precision)
    -vexel_live.fx_allocated_carrying(e.original,e.carrying,previous,c.precision), (fx.evidence->>'amount')::numeric,fx.evidence
  FROM vexel_live.fx_exposures e JOIN vexel_live.journals j ON j.id=e.source_journal
  JOIN vexel_live.charts c ON c.id=j.chart_id AND c.active_window @> as_of
  CROSS JOIN LATERAL (SELECT vexel_live.convert_fx(e.specification_id,quantity,e.currency,j.currency,c.precision,as_of) AS evidence) fx
  WHERE e.id=exposure AND quantity>0 AND previous>=0 AND previous+quantity<=e.original
    AND fx.evidence IS NOT NULL AND e.recognized_at<=as_of
$$;

CREATE FUNCTION vexel_live.guard_fx_subledger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  request vexel_live.fx_settlement_requests%ROWTYPE;
  prior numeric;
  planned record;
BEGIN
  IF NOT vexel_live.fixture_evidence_allowed() THEN RAISE EXCEPTION 'FX subledger is restricted to isolated staging'; END IF;
  IF TG_TABLE_NAME='fx_exposures' THEN
    IF NOT EXISTS(SELECT 1 FROM vexel_live.fx_recognition(NEW.id) e WHERE
      (e.source_journal,e.account_id,e.specification_id,e.currency,e.original,e.carrying,e.recognition,e.recognized_at)
      IS NOT DISTINCT FROM (NEW.source_journal,NEW.account_id,NEW.specification_id,NEW.currency,NEW.original,NEW.carrying,NEW.recognition,NEW.recognized_at))
    THEN RAISE EXCEPTION 'Invalid FX recognition source'; END IF;
  ELSIF TG_TABLE_NAME='fx_settlement_requests' THEN
    IF NOT EXISTS(SELECT 1 FROM vexel_live.identities WHERE id=NEW.requester AND role='operations')
    THEN RAISE EXCEPTION 'Operations requester required'; END IF;
  ELSE
    SELECT * INTO STRICT request FROM vexel_live.fx_settlement_requests WHERE id=NEW.id;
    IF NEW.approver=request.requester OR NOT EXISTS(SELECT 1 FROM vexel_live.identities WHERE id=NEW.approver AND role='finance')
    THEN RAISE EXCEPTION 'Separate Finance approver required'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(request.exposure_id::text,180));
    PERFORM pg_advisory_xact_lock_shared(84261,13);
    NEW.cutoff:=clock_timestamp();
    SELECT coalesce(sum(r.original),0) INTO prior FROM vexel_live.fx_settlements s
      JOIN vexel_live.fx_settlement_requests r ON r.id=s.id WHERE r.exposure_id=request.exposure_id;
    SELECT * INTO planned FROM vexel_live.fx_settlement_plan(request.exposure_id,request.original,prior,NEW.cutoff);
    IF NOT FOUND THEN RAISE EXCEPTION 'FX settlement unavailable or exceeds remaining exposure'; END IF;
    NEW.carrying:=planned.carrying; NEW.value:=planned.value; NEW.evidence:=planned.evidence;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION vexel_live.fx_exposure_movements(event uuid)
RETURNS TABLE(account_id uuid,kind text,chart_id uuid,entity text,currency text,debit text,credit text,amount numeric,period_id uuid)
LANGUAGE sql STABLE AS $$
  SELECT e.account_id,'fx_recognition',j.chart_id,j.entity,j.currency,'fx_clearing','broker_control',trim_scale(e.carrying),j.functional_period_id
  FROM vexel_live.fx_exposures e JOIN vexel_live.journals j ON j.id=e.source_journal WHERE e.id=event
  UNION ALL
  SELECT e.account_id,l.kind,c.id,j.entity,j.currency,l.debit,l.credit,trim_scale(l.amount),p.id
  FROM vexel_live.fx_settlements s JOIN vexel_live.fx_settlement_requests r ON r.id=s.id
  JOIN vexel_live.fx_exposures e ON e.id=r.exposure_id JOIN vexel_live.journals j ON j.id=e.source_journal
  JOIN vexel_live.charts c ON c.id=j.chart_id AND c.active_window @> s.cutoff
  JOIN vexel_live.functional_accounting_periods p ON p.entity=j.entity AND p.effective_window @> s.cutoff
  CROSS JOIN LATERAL (VALUES ('fx_settlement','broker_control','fx_clearing',s.carrying),
    ('fx_realized',CASE WHEN s.value>s.carrying THEN 'broker_control' ELSE 'fx_loss' END,
      CASE WHEN s.value>s.carrying THEN 'fx_gain' ELSE 'broker_control' END,abs(s.value-s.carrying))
  ) l(kind,debit,credit,amount) WHERE s.id=event AND l.amount>0
$$;

CREATE FUNCTION vexel_live.guard_fx_exposure_journal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(NEW.functional_period_id::text,170));
  IF NOT vexel_live.fixture_evidence_allowed() OR EXISTS(SELECT 1 FROM vexel_live.functional_accounting_closures
    WHERE period_id=NEW.functional_period_id) OR NOT EXISTS (
      SELECT 1 FROM vexel_live.fx_exposure_movements(NEW.event_id) l
      WHERE NEW.book='broker' AND (l.account_id,l.kind,l.chart_id,l.entity,l.currency,l.debit,l.credit,l.amount,l.period_id)
       =(NEW.account_id,NEW.kind,NEW.chart_id,NEW.entity,NEW.currency,NEW.debit,NEW.credit,NEW.amount,NEW.functional_period_id)
  ) THEN RAISE EXCEPTION 'FX exposure journal lacks valid evidence or an open accounting period'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verify_fx_exposure_journal BEFORE INSERT ON vexel_live.journals
FOR EACH ROW WHEN (NEW.kind IN ('fx_recognition','fx_settlement','fx_realized'))
EXECUTE FUNCTION vexel_live.guard_fx_exposure_journal();

DO $$ DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['fx_exposures','fx_settlement_requests','fx_settlements'] LOOP
    EXECUTE format('CREATE TRIGGER verify_source BEFORE INSERT ON vexel_live.%I FOR EACH ROW
      EXECUTE FUNCTION vexel_live.guard_fx_subledger()',relation);
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.%I FOR EACH STATEMENT
      EXECUTE FUNCTION vexel_live.prevent_environment_change()',relation);
    EXECUTE format('REVOKE ALL ON vexel_live.%I FROM PUBLIC',relation);
  END LOOP;
END $$;

CREATE FUNCTION vexel_live.check_fx_subledger_commit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected integer;
BEGIN
  IF TG_TABLE_NAME='fills' THEN
    IF EXISTS(SELECT 1 FROM vexel_live.fx_recognition(NEW.id)) AND NOT EXISTS(
      SELECT 1 FROM vexel_live.fx_exposures WHERE id=NEW.id
    ) THEN RAISE EXCEPTION 'Missing FX recognition'; END IF;
  ELSE
    IF TG_TABLE_NAME='fx_exposures' THEN expected:=1;
    ELSE
      expected:=(NEW.carrying>0)::int+(NEW.value<>NEW.carrying)::int;
      IF NOT EXISTS (SELECT 1 FROM vexel_live.audit_outbox a WHERE a.event_id=NEW.id
        AND a.kind='staging.fx.settled.v1' AND a.actor=NEW.approver)
      THEN RAISE EXCEPTION 'Missing FX settlement audit evidence'; END IF;
      IF NOT EXISTS (SELECT 1 FROM vexel_live.fx_settlement_requests r JOIN vexel_live.fx_exposures e ON e.id=r.exposure_id
        JOIN vexel_live.journals j ON j.id=e.source_journal
        JOIN vexel_live.functional_accounting_periods p ON p.entity=j.entity AND p.effective_window @> NEW.cutoff
        WHERE r.id=NEW.id AND NOT EXISTS (SELECT 1 FROM vexel_live.functional_accounting_closures c WHERE c.period_id=p.id))
      THEN RAISE EXCEPTION 'No open FX settlement period'; END IF;
    END IF;
    IF (SELECT count(*) FROM vexel_live.journals WHERE event_id=NEW.id
      AND kind IN ('fx_recognition','fx_settlement','fx_realized'))<>expected
    THEN RAISE EXCEPTION 'Incomplete FX clearing or gain/loss postings'; END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_fx_source AFTER INSERT ON vexel_live.fills
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vexel_live.check_fx_subledger_commit();
CREATE CONSTRAINT TRIGGER complete_fx_recognition AFTER INSERT ON vexel_live.fx_exposures
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vexel_live.check_fx_subledger_commit();
CREATE CONSTRAINT TRIGGER complete_fx_settlement AFTER INSERT ON vexel_live.fx_settlements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vexel_live.check_fx_subledger_commit();

-- Keep account and functional trade postings in the existing journal. Only
-- explicitly governed functional records use a chart distinct from the account chart.
ALTER TABLE vexel_live.journals DROP CONSTRAINT journals_kind_check;
ALTER TABLE vexel_live.journals ADD CHECK(kind IN
  ('test_seed','pnl','commission','financing','reversal','functional_pnl','functional_commission'));
ALTER TABLE vexel_live.journals ADD COLUMN settlement_account_id uuid GENERATED ALWAYS AS (
  CASE WHEN kind IN ('functional_pnl','functional_commission') THEN NULL ELSE account_id END
) STORED;
ALTER TABLE vexel_live.journals DROP CONSTRAINT journals_account_id_chart_id_entity_currency_fkey;
ALTER TABLE vexel_live.journals ADD FOREIGN KEY(settlement_account_id,chart_id,entity,currency)
  REFERENCES vexel_live.account_books(account_id,chart_id,entity,currency);
ALTER TABLE vexel_live.journals ADD FOREIGN KEY(account_id) REFERENCES vexel_live.accounts;
ALTER TABLE vexel_live.journals ADD FOREIGN KEY(chart_id,entity,currency) REFERENCES vexel_live.charts(id,entity,currency);

CREATE TABLE vexel_live.functional_accounting_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity text NOT NULL,
  effective_window tstzrange NOT NULL CHECK(NOT isempty(effective_window) AND lower_inc(effective_window) AND NOT upper_inc(effective_window)
    AND NOT lower_inf(effective_window) AND NOT upper_inf(effective_window)),
  authorized_by uuid NOT NULL,
  authority_role text GENERATED ALWAYS AS ('policy_reviewer'::text) STORED,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(authorized_by,authority_role) REFERENCES vexel_live.identities(id,role),
  UNIQUE(entity,effective_window)
);
CREATE TABLE vexel_live.functional_accounting_closures (
  period_id uuid PRIMARY KEY REFERENCES vexel_live.functional_accounting_periods,
  closed_by uuid NOT NULL,
  authority_role text GENERATED ALWAYS AS ('policy_activator'::text) STORED,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(closed_by,authority_role) REFERENCES vexel_live.identities(id,role)
);
ALTER TABLE vexel_live.journals ADD COLUMN functional_period_id uuid REFERENCES vexel_live.functional_accounting_periods;
ALTER TABLE vexel_live.journals ADD CHECK ((functional_period_id IS NOT NULL)=(kind IN ('functional_pnl','functional_commission')));

CREATE FUNCTION vexel_live.guard_functional_accounting_calendar() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT vexel_live.fixture_evidence_allowed() THEN RAISE EXCEPTION 'Functional periods are restricted to isolated staging'; END IF;
  NEW.recorded_at:=clock_timestamp();
  IF TG_TABLE_NAME='functional_accounting_periods' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.entity,17));
    IF EXISTS(SELECT 1 FROM vexel_live.functional_accounting_periods p WHERE p.entity=NEW.entity AND p.effective_window && NEW.effective_window)
    THEN RAISE EXCEPTION 'Overlapping functional accounting period'; END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.period_id::text,170));
  END IF;
  RETURN NEW;
END $$;
DO $$ DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['functional_accounting_periods','functional_accounting_closures'] LOOP
    EXECUTE format('CREATE TRIGGER verify_calendar BEFORE INSERT ON vexel_live.%I FOR EACH ROW
      EXECUTE FUNCTION vexel_live.guard_functional_accounting_calendar()',relation);
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.%I FOR EACH STATEMENT
      EXECUTE FUNCTION vexel_live.prevent_environment_change()',relation);
    EXECUTE format('REVOKE ALL ON vexel_live.%I FROM PUBLIC',relation);
  END LOOP;
END $$;

CREATE FUNCTION vexel_live.functional_trade_lines(fill uuid,pnl jsonb,fee jsonb)
RETURNS TABLE(kind text,chart_id uuid,entity text,currency text,debit text,credit text,amount numeric,period_id uuid)
LANGUAGE sql STABLE AS $$
  WITH governed AS (
    SELECT f.fx_at,a.legal_entity FROM vexel_live.fills f JOIN vexel_live.orders o ON o.id=f.order_id
    JOIN vexel_live.accounts a ON a.id=o.account_id JOIN vexel_live.trading_versions s ON s.id=f.specification_id
    WHERE f.id=fill AND (s.terms->'fx') @> '{"functionalPosting":true}'
  ), amounts AS (
    SELECT 'functional_pnl' AS kind,pnl AS evidence,(pnl->>'amount')::numeric AS signed_amount
    UNION ALL SELECT 'functional_commission',fee,(fee->>'amount')::numeric
  )
  SELECT a.kind,c.id,c.entity,c.currency,
    CASE WHEN a.kind='functional_pnl' AND a.signed_amount>0 THEN 'dealing' ELSE 'broker_control' END,
    CASE WHEN a.kind='functional_commission' THEN 'commission'
      WHEN a.signed_amount>0 THEN 'broker_control' ELSE 'dealing' END,trim_scale(abs(a.signed_amount)),p.id
  FROM governed g CROSS JOIN amounts a
  JOIN vexel_live.charts c ON c.entity=g.legal_entity AND c.currency=a.evidence->>'currency'
    AND c.precision=(a.evidence->>'precision')::integer AND c.active_window @> g.fx_at
  JOIN vexel_live.functional_accounting_periods p ON p.entity=g.legal_entity AND p.effective_window @> g.fx_at
  WHERE a.signed_amount<>0
$$;

CREATE FUNCTION vexel_live.guard_functional_trade_journal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(NEW.functional_period_id::text,170));
  IF EXISTS(SELECT 1 FROM vexel_live.functional_accounting_closures WHERE period_id=NEW.functional_period_id)
  THEN RAISE EXCEPTION 'Functional accounting period is closed'; END IF;
  IF NOT vexel_live.fixture_evidence_allowed() OR NOT EXISTS (
    SELECT 1 FROM vexel_live.fills f JOIN vexel_live.orders o ON o.id=f.order_id
    CROSS JOIN LATERAL vexel_live.functional_trade_lines(f.id,f.fx_evidence->'functionalPnl',f.fx_evidence->'functionalCommission') l
    WHERE f.id=NEW.event_id AND o.account_id=NEW.account_id AND NEW.book='broker'
      AND (l.kind,l.chart_id,l.entity,l.currency,l.debit,l.credit,l.amount,l.period_id)=
        (NEW.kind,NEW.chart_id,NEW.entity,NEW.currency,NEW.debit,NEW.credit,NEW.amount,NEW.functional_period_id)
  ) THEN RAISE EXCEPTION 'Functional trade journal does not match approved evidence'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verify_functional_trade BEFORE INSERT ON vexel_live.journals
FOR EACH ROW WHEN (NEW.kind IN ('functional_pnl','functional_commission'))
EXECUTE FUNCTION vexel_live.guard_functional_trade_journal();

CREATE FUNCTION vexel_live.check_functional_trade_commit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM vexel_live.trading_versions s WHERE s.id=NEW.specification_id
    AND (s.terms->'fx') @> '{"functionalPosting":true}') THEN
    IF NEW.fx_evidence->'functionalPnl'->>'amount' IS NULL
      OR NEW.fx_evidence->'functionalCommission'->>'amount' IS NULL
      OR (SELECT count(*) FROM vexel_live.journals j WHERE j.event_id=NEW.id
        AND j.kind IN ('functional_pnl','functional_commission')) <>
        (((NEW.fx_evidence->'functionalPnl'->>'amount')::numeric<>0)::int
         +((NEW.fx_evidence->'functionalCommission'->>'amount')::numeric<>0)::int)
    THEN RAISE EXCEPTION 'Incomplete functional trade journals'; END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_functional_trade AFTER INSERT ON vexel_live.fills
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vexel_live.check_functional_trade_commit();

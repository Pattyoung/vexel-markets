ALTER TABLE vexel_live.trading_versions DROP CONSTRAINT trading_versions_kind_check;
ALTER TABLE vexel_live.trading_versions ADD CHECK(kind IN
  ('specification','entitlement','execution','risk','test_entitlement','account_risk','history_rights'));
ALTER TABLE vexel_live.trading_versions ADD COLUMN account_id uuid REFERENCES vexel_live.accounts;
ALTER TABLE vexel_live.trading_versions ADD CHECK ((kind='account_risk')=(account_id IS NOT NULL));
CREATE INDEX trading_versions_account_risk ON vexel_live.trading_versions(account_id) WHERE kind='account_risk';
CREATE OR REPLACE VIEW vexel_live.effective_trading_versions AS
SELECT v.* FROM vexel_live.trading_versions v JOIN vexel_live.trading_version_activations a ON a.version_id=v.id
WHERE a.activated_at<=clock_timestamp() AND v.effective_window @> clock_timestamp()
  AND NOT EXISTS(SELECT 1 FROM vexel_live.trading_version_retirements r WHERE r.version_id=v.id);

-- Keep the original instrument-approval guard. A separate scope is selected for
-- account overlays so activation is serialized with order admission.
CREATE OR REPLACE FUNCTION vexel_live.lock_trading_version_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal vexel_live.trading_versions%ROWTYPE;
BEGIN
  SELECT * INTO STRICT proposal FROM vexel_live.trading_versions WHERE id=NEW.version_id;
  IF proposal.kind='account_risk' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(proposal.account_id::text,230));
    IF NOT vexel_live.fixture_evidence_allowed() THEN RAISE EXCEPTION 'Staging account policy required'; END IF;
  ELSE
    PERFORM 1 FROM vexel_live.instruments WHERE id=proposal.instrument_id FOR UPDATE;
  END IF;
  IF TG_TABLE_NAME='trading_version_retirements' THEN
    NEW.retired_at:=clock_timestamp();
    RETURN NEW;
  END IF;
  IF upper(proposal.effective_window)<=clock_timestamp() OR EXISTS (
    SELECT 1 FROM vexel_live.trading_versions v
    JOIN vexel_live.trading_version_activations a ON a.version_id=v.id
    WHERE v.kind=proposal.kind AND
      (CASE WHEN proposal.kind='account_risk' THEN v.account_id=proposal.account_id ELSE v.instrument_id=proposal.instrument_id END)
      AND v.effective_window && proposal.effective_window
      AND NOT EXISTS (SELECT 1 FROM vexel_live.trading_version_retirements r WHERE r.version_id=v.id)
  ) THEN RAISE EXCEPTION 'Live authority window expired or overlaps an active policy' USING ERRCODE='23514'; END IF;
  IF proposal.kind='entitlement' AND (
    NOT proposal.terms @> '{"liveStatus":"LIVE_AUTHORIZED","internalUse":true,"customerDisplay":true,"derivedPricing":true,"commercialExecution":true}'::jsonb
    OR length(btrim(coalesce(proposal.terms->>'agreementReference','')))=0
    OR length(btrim(coalesce(proposal.terms->>'provider','')))=0 OR proposal.terms->>'provider'='sourced-replay'
    OR length(btrim(coalesce(proposal.terms->>'feed','')))=0
    OR length(btrim(coalesce(proposal.terms->>'providerSymbol','')))=0
  ) THEN RAISE EXCEPTION 'Live executable pricing rights are incomplete' USING ERRCODE='23514'; END IF;
  NEW.activated_at:=clock_timestamp();
  RETURN NEW;
END $$;

CREATE FUNCTION vexel_live.portfolio_band_requirement(rule jsonb,gross numeric,digits integer) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  band jsonb;
  lower_bound numeric:=0;
  upper_bound numeric;
  slice numeric;
  initial_rate numeric;
  maintenance_rate numeric;
  initial numeric:=0;
  maintenance numeric:=0;
  final_band boolean:=false;
BEGIN
  IF gross IS NULL OR gross<0 OR rule->>'model' IS DISTINCT FROM 'account_notional_v1'
    OR jsonb_typeof(rule->'bands') IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;
  IF jsonb_array_length(rule->'bands') NOT BETWEEN 1 AND 32 THEN RETURN NULL; END IF;
  FOR band IN SELECT value FROM jsonb_array_elements(rule->'bands') LOOP
    IF final_band OR coalesce(band->>'initialRate','') !~ '^[0-9]{1,5}(\.[0-9]{1,8})?$'
      OR coalesce(band->>'maintenanceRate','') !~ '^[0-9]{1,5}(\.[0-9]{1,8})?$'
      OR NOT band ? 'upTo' THEN RETURN NULL; END IF;
    initial_rate:=(band->>'initialRate')::numeric;
    maintenance_rate:=(band->>'maintenanceRate')::numeric;
    IF initial_rate<=0 OR maintenance_rate<=0 OR initial_rate>1 OR maintenance_rate>initial_rate THEN RETURN NULL; END IF;
    IF band->'upTo'='null'::jsonb THEN final_band:=true;upper_bound:=greatest(gross,lower_bound);
    ELSIF band->>'upTo' ~ '^[0-9]{1,16}(\.[0-9]{1,8})?$' THEN
      upper_bound:=(band->>'upTo')::numeric;
      IF upper_bound<=lower_bound THEN RETURN NULL; END IF;
    ELSE RETURN NULL; END IF;
    slice:=greatest(0,least(gross,upper_bound)-lower_bound);
    initial:=initial+slice*initial_rate;
    maintenance:=maintenance+slice*maintenance_rate;
    lower_bound:=upper_bound;
  END LOOP;
  IF NOT final_band THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('initial',trim_scale(round(initial,digits))::text,
    'maintenance',trim_scale(round(maintenance,digits))::text);
END $$;

CREATE FUNCTION vexel_live.portfolio_snapshot(target uuid,marks uuid[],as_of timestamptz,exclude_instruction uuid DEFAULT NULL,
  proposed_instrument uuid DEFAULT NULL,proposed_specification uuid DEFAULT NULL,proposed_lots numeric DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH approved AS (
    SELECT v.id,v.terms,b.currency,c.precision
    FROM vexel_live.trading_versions v JOIN vexel_live.trading_version_activations a ON a.version_id=v.id
    JOIN vexel_live.account_books b ON b.account_id=v.account_id JOIN vexel_live.charts c ON c.id=b.chart_id
    WHERE v.account_id=target AND v.kind='account_risk' AND a.activated_at<=as_of AND v.effective_window @> as_of
      AND NOT EXISTS(SELECT 1 FROM vexel_live.trading_version_retirements r WHERE r.version_id=v.id AND r.retired_at<=as_of)
  ), legs AS (
    SELECT p.instrument_id,p.specification_id,p.remaining AS lots,true AS open,'position' AS source,p.position_id AS source_id
      FROM vexel_live.positions p WHERE p.account_id=target AND p.remaining<>0
    UNION ALL SELECT s.instrument_id,s.specification_id,
      (s.terms->>'lots')::numeric*CASE WHEN s.side='buy' THEN 1 ELSE -1 END,false,'pending',s.id
      FROM vexel_live.staging_instructions s WHERE s.account_id=target AND s.kind<>'protection'
        AND s.state IN ('working','armed') AND s.id IS DISTINCT FROM exclude_instruction
    UNION ALL SELECT proposed_instrument,proposed_specification,proposed_lots,false,'proposed',NULL::uuid
      WHERE proposed_instrument IS NOT NULL
  ), valued AS (
    SELECT l.*,i.asset_class,q.id AS quote_id,s.terms->>'quoteCurrency' AS source_currency,
      CASE WHEN coalesce(s.terms->>'portfolioNotionalMultiplier','')~'^[0-9]{1,16}(\.[0-9]{1,8})?$'
        AND (s.terms->>'portfolioNotionalMultiplier')::numeric>0
        THEN vexel_live.convert_fx(l.specification_id,-abs(l.lots)*(s.terms->>'portfolioNotionalMultiplier')::numeric*
          CASE WHEN l.open THEN CASE WHEN l.lots>0 THEN q.bid ELSE q.ask END
            ELSE CASE WHEN l.lots>0 THEN q.ask ELSE q.bid END END,
          s.terms->>'quoteCurrency',a.currency,a.precision,as_of)
      END AS conversion
    FROM legs l CROSS JOIN approved a JOIN vexel_live.instruments i ON i.id=l.instrument_id
    JOIN vexel_live.trading_versions s ON s.id=l.specification_id
    LEFT JOIN LATERAL (SELECT id,bid,ask FROM vexel_live.quotes WHERE instrument_id=l.instrument_id AND (marks IS NULL OR id=ANY(marks))
      AND source_at<=as_of AND received_at<=as_of AND valid_until>as_of ORDER BY sequence DESC LIMIT 1) q ON true
  ), exposure AS (
    SELECT *,abs((conversion->>'amount')::numeric) AS notional FROM valued
  ), totals AS (
    SELECT coalesce(sum(notional),0) AS gross,coalesce(sum(sign(lots)*notional),0) AS net,
      coalesce(sum(notional) FILTER(WHERE open),0) AS open_gross,count(*) FILTER(WHERE notional IS NULL) AS unavailable
    FROM exposure
  ), concentrations AS (
    SELECT coalesce((SELECT max(amount) FROM (SELECT sum(notional) AS amount FROM exposure GROUP BY instrument_id)i),0) AS instrument,
      coalesce((SELECT max(amount) FROM (SELECT sum(notional) AS amount FROM exposure GROUP BY asset_class)g),0) AS asset
  ), assessed AS (
    SELECT a.*,t.*,g.instrument,g.asset,
      vexel_live.portfolio_band_requirement(a.terms,t.open_gross,a.precision) AS open_margin,
      vexel_live.portfolio_band_requirement(a.terms,t.gross,a.precision) AS total_margin
    FROM approved a CROSS JOIN totals t CROSS JOIN concentrations g
  )
  SELECT coalesce((SELECT jsonb_build_object('status',CASE WHEN unavailable>0 OR total_margin IS NULL THEN 'unavailable'
      WHEN gross>(terms->>'maxGross')::numeric THEN 'gross_limit'
      WHEN abs(net)>(terms->>'maxNet')::numeric THEN 'net_limit'
      WHEN instrument>(terms->>'maxInstrumentShare')::numeric*gross THEN 'instrument_concentration'
      WHEN asset>(terms->>'maxAssetClassShare')::numeric*gross THEN 'asset_class_concentration' ELSE 'current' END,
    'policyId',id,'currency',currency,'gross',CASE WHEN unavailable=0 THEN trim_scale(gross)::text END,
    'net',CASE WHEN unavailable=0 THEN trim_scale(net)::text END,'openMargin',CASE WHEN unavailable=0 THEN open_margin END,
    'totalMargin',CASE WHEN unavailable=0 THEN total_margin END,
    'evidence',coalesce((SELECT jsonb_agg(to_jsonb(e)||jsonb_build_object('lots',lots::text,'notional',notional::text)
      ORDER BY source,source_id,instrument_id) FROM exposure e),'[]'),
    'asOf',as_of) FROM assessed),CASE WHEN EXISTS(SELECT 1 FROM vexel_live.trading_versions v
      JOIN vexel_live.trading_version_activations a ON a.version_id=v.id WHERE v.account_id=target AND a.activated_at<=as_of)
      THEN '{"status":"policy_unavailable"}'::jsonb ELSE '{"status":"unconfigured"}'::jsonb END)
$$;


CREATE OR REPLACE FUNCTION vexel_live.guard_staging_policy_workflow() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal vexel_live.trading_versions%ROWTYPE;
BEGIN
  SELECT * INTO STRICT proposal FROM vexel_live.trading_versions WHERE id=NEW.version_id;
  IF proposal.terms->>'staffWorkflow' IS DISTINCT FROM 'staging_v1' THEN
    IF TG_TABLE_NAME IN ('staging_policy_finance_reviews','staging_policy_declines')
    THEN RAISE EXCEPTION 'Staging policy version is required'; END IF;
    RETURN NEW;
  END IF;
  IF NOT vexel_live.fixture_evidence_allowed() OR proposal.kind NOT IN ('risk','specification','account_risk','history_rights')
    THEN RAISE EXCEPTION 'Staging policy boundary'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.version_id::text,220));
  IF EXISTS(SELECT 1 FROM vexel_live.staging_policy_declines d WHERE d.version_id=NEW.version_id)
    THEN RAISE EXCEPTION 'Proposal was declined'; END IF;
  IF TG_TABLE_NAME='staging_policy_declines' AND EXISTS(
    SELECT 1 FROM vexel_live.trading_version_activations a WHERE a.version_id=NEW.version_id)
    THEN RAISE EXCEPTION 'Active proposal must be retired'; END IF;
  IF TG_TABLE_NAME='trading_version_activations' THEN
    IF NOT EXISTS(SELECT 1 FROM vexel_live.staging_policy_finance_reviews f WHERE f.version_id=NEW.version_id)
      THEN RAISE EXCEPTION 'Finance approval required'; END IF;
    IF proposal.kind='specification' AND NOT EXISTS(
      SELECT 1 FROM vexel_live.effective_trading_versions t WHERE t.instrument_id=proposal.instrument_id
        AND t.kind='test_entitlement' AND t.terms->>'provider'=proposal.terms->>'provider'
        AND t.terms->>'feed'=proposal.terms->>'feed')
      THEN RAISE EXCEPTION 'Effective staging price authority required'; END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION vexel_live.verify_portfolio_evidence(target uuid,snapshot jsonb) RETURNS boolean
LANGUAGE sql STABLE AS $$
  WITH policy AS (
    SELECT v.id,v.terms,b.currency,c.precision,(snapshot->>'asOf')::timestamptz AS cutoff
    FROM vexel_live.trading_versions v JOIN vexel_live.trading_version_activations a ON a.version_id=v.id
    JOIN vexel_live.account_books b ON b.account_id=v.account_id JOIN vexel_live.charts c ON c.id=b.chart_id
    WHERE v.id::text=snapshot->>'policyId' AND v.kind='account_risk' AND v.account_id=target
      AND a.activated_at<=(snapshot->>'asOf')::timestamptz AND v.effective_window @> (snapshot->>'asOf')::timestamptz
      AND NOT EXISTS (SELECT 1 FROM vexel_live.trading_version_retirements r
        WHERE r.version_id=v.id AND r.retired_at<=(snapshot->>'asOf')::timestamptz)
  ), legs AS (
    SELECT l evidence,(l->>'lots')::numeric AS lots,l->>'open'='true' AS open,
      CASE WHEN q.id IS NOT NULL AND s.instrument_id=q.instrument_id AND q.instrument_id::text=l->>'instrument_id'
        AND q.received_at<=p.cutoff AND q.valid_until>p.cutoff
        THEN vexel_live.convert_fx(s.id,-abs((l->>'lots')::numeric)*(s.terms->>'portfolioNotionalMultiplier')::numeric*
          CASE WHEN l->>'open'='true' THEN CASE WHEN (l->>'lots')::numeric>0 THEN q.bid ELSE q.ask END
            ELSE CASE WHEN (l->>'lots')::numeric>0 THEN q.ask ELSE q.bid END END,
          s.terms->>'quoteCurrency',p.currency,p.precision,p.cutoff) END AS conversion
    FROM policy p CROSS JOIN LATERAL jsonb_array_elements(snapshot->'evidence') l
    LEFT JOIN vexel_live.quotes q ON q.id::text=l->>'quote_id'
    LEFT JOIN vexel_live.trading_versions s ON s.id::text=l->>'specification_id'
  ), totals AS (
    SELECT count(*) FILTER(WHERE conversion IS NULL OR conversion IS DISTINCT FROM evidence->'conversion') AS mismatches,
      coalesce(sum(abs((conversion->>'amount')::numeric)),0) AS gross,
      coalesce(sum(abs((conversion->>'amount')::numeric)) FILTER(WHERE open),0) AS open_gross,
      coalesce(sum(sign(lots)*abs((conversion->>'amount')::numeric)),0) AS net FROM legs
  )
  SELECT coalesce((SELECT mismatches=0 AND gross=(snapshot->>'gross')::numeric AND net=(snapshot->>'net')::numeric
    AND vexel_live.portfolio_band_requirement(p.terms,gross,p.precision)=snapshot->'totalMargin'
    AND vexel_live.portfolio_band_requirement(p.terms,open_gross,p.precision)=snapshot->'openMargin'
    FROM policy p CROSS JOIN totals),false)
$$;

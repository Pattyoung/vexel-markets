CREATE OR REPLACE FUNCTION vexel_live.account_margin_requirement(account uuid,specification uuid,risk jsonb,lots numeric,
  currency text,digits integer,cutoff timestamptz,price numeric) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  product record;
  spec jsonb;
  floor_margin jsonb;
  notional numeric;
  initial numeric;
  maintenance numeric;
  fraction numeric;
  fx jsonb;
  numerator numeric;
  denominator numeric;
  scale numeric;
BEGIN
  floor_margin:=vexel_live.margin_requirement(specification,risk,lots,currency,digits,cutoff);
  IF floor_margin IS NULL THEN RETURN NULL; END IF;
  SELECT vexel_live.current_product_leverage(account,cutoff) AS leverage,c.policy_id,p.terms INTO product FROM vexel_live.staging_account_configurations c
    JOIN vexel_live.trading_versions p ON p.id=c.policy_id WHERE c.account_id=account;
  IF NOT FOUND OR product.terms->>'marginModel' IS DISTINCT FROM 'notional_v1' THEN RETURN floor_margin; END IF;
  IF NOT vexel_live.fixture_evidence_allowed() OR price IS NULL OR price<=0
    OR coalesce(risk->>'maxProductLeverage','') !~ '^[1-9][0-9]{0,8}$'
    OR product.leverage>(risk->>'maxProductLeverage')::integer
    OR coalesce(product.terms->>'maintenanceFraction','') !~ '^(0\.[0-9]{1,8}|1)$' THEN RETURN NULL; END IF;
  SELECT terms INTO spec FROM vexel_live.trading_versions WHERE id=specification;
  IF (spec->>'method' IS DISTINCT FROM 'linear' AND (spec->>'method' IS DISTINCT FROM 'tick_value_v1' OR spec->>'productMarginBasis' IS DISTINCT FROM 'quote_tick_notional_v1')) OR vexel_live.contract_multiplier(spec) IS NULL OR coalesce(spec->>'quoteCurrency','') !~ '^[A-Z]{3}$' THEN RETURN NULL; END IF;
  fraction:=(product.terms->>'maintenanceFraction')::numeric;
  IF fraction<=0 THEN RETURN NULL; END IF;
  notional:=price*lots*vexel_live.contract_multiplier(spec);
  fx:=vexel_live.convert_fx(specification,-notional,spec->>'quoteCurrency',currency,digits,cutoff);
  IF fx IS NULL THEN RETURN NULL; END IF;
  scale:=power(10::numeric,digits);
  numerator:=abs((fx->>'numerator')::numeric)*scale;
  denominator:=(fx->>'denominator')::numeric*product.leverage;
  initial:=(div(numerator,denominator)+CASE WHEN mod(numerator,denominator)>0 THEN 1 ELSE 0 END)/scale;
  numerator:=numerator*fraction;
  maintenance:=(div(numerator,denominator)+CASE WHEN mod(numerator,denominator)>0 THEN 1 ELSE 0 END)/scale;
  RETURN (CASE WHEN spec->>'method'='tick_value_v1' THEN jsonb_build_object('basis','quote_tick_notional_v1','tickValue',spec->>'tickValue','tick',spec->'pricing'->>'tick') ELSE '{}'::jsonb END)||jsonb_build_object('mode','product_notional_v1','productPolicyId',product.policy_id,
    'leverage',product.leverage,'price',trim_scale(price)::text,'notionalFx',fx,'floor',floor_margin,
    'initial',trim_scale(greatest((floor_margin->>'initial')::numeric,initial))::text,
    'maintenance',trim_scale(greatest(coalesce((floor_margin->>'maintenance')::numeric,0),maintenance))::text);
END $$;

CREATE OR REPLACE FUNCTION vexel_live.validate_staging_product_instruments() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  proposal vexel_live.trading_versions%ROWTYPE;
  member record;
  instrument_class text;
  at_time timestamptz;
BEGIN
  SELECT * INTO STRICT proposal FROM vexel_live.trading_versions WHERE id=NEW.version_id;
  IF proposal.kind<>'account_product' OR NOT proposal.terms ? 'instruments' THEN RETURN NEW; END IF;
  IF NOT vexel_live.fixture_evidence_allowed()
    OR proposal.terms->>'staffWorkflow' IS DISTINCT FROM 'staging_v1'
    OR jsonb_typeof(proposal.terms->'instruments') IS DISTINCT FROM 'array'
    OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(proposal.terms->'instruments') entry
      WHERE entry->>'id'=proposal.instrument_id::text)
  THEN RAISE EXCEPTION 'Staging product scope must include its anchor instrument'; END IF;

  PERFORM 1 FROM vexel_live.instruments i
    JOIN jsonb_array_elements(proposal.terms->'instruments') entry ON i.id=(entry->>'id')::uuid
    ORDER BY i.id FOR UPDATE OF i;
  IF TG_TABLE_NAME='trading_version_retirements' THEN RETURN NEW; END IF;
  at_time:=greatest(clock_timestamp(),lower(proposal.effective_window));
  FOR member IN SELECT * FROM jsonb_to_recordset(proposal.terms->'instruments')
    AS m(id uuid,"maxLeverage" integer,"orderTypes" jsonb)
  LOOP
    SELECT asset_class INTO instrument_class FROM vexel_live.instruments WHERE id=member.id;
    IF instrument_class IS NULL OR coalesce(proposal.terms->'assetClassLeverage'->>instrument_class,'') !~ '^[1-9][0-9]{0,8}$'
      OR member."maxLeverage" IS NULL OR member."maxLeverage"<1
      OR jsonb_typeof(member."orderTypes") IS DISTINCT FROM 'array'
      OR jsonb_array_length(member."orderTypes")=0 OR NOT EXISTS(
      SELECT 1 FROM vexel_live.trading_versions s
      JOIN vexel_live.trading_versions p USING(instrument_id)
      JOIN vexel_live.trading_versions e USING(instrument_id)
      JOIN vexel_live.trading_versions r USING(instrument_id)
      JOIN vexel_live.trading_version_activations sa ON sa.version_id=s.id
      JOIN vexel_live.trading_version_activations pa ON pa.version_id=p.id
      JOIN vexel_live.trading_version_activations ea ON ea.version_id=e.id
      JOIN vexel_live.trading_version_activations ra ON ra.version_id=r.id
      WHERE s.instrument_id=member.id AND s.kind='specification' AND p.kind='test_entitlement'
        AND e.kind='execution' AND r.kind='risk' AND e.terms->>'model'='instant'
        AND (s.terms->>'method'='linear' OR (s.terms->>'method'='tick_value_v1' AND s.terms->>'productMarginBasis'='quote_tick_notional_v1'))
        AND vexel_live.contract_multiplier(s.terms) IS NOT NULL AND s.terms->>'quoteCurrency' ~ '^[A-Z]{3}$'
        AND p.terms->>'provider'=s.terms->>'provider' AND p.terms->>'feed'=s.terms->>'feed'
        AND s.terms->'orderTypes' @> member."orderTypes"
        AND r.terms->>'pendingMargin'='reserve_fixed_v1' AND r.terms->>'maxProductLeverage' ~ '^[1-9][0-9]{0,8}$'
        AND s.effective_window @> at_time AND p.effective_window @> at_time
        AND e.effective_window @> at_time AND r.effective_window @> at_time
        AND NOT EXISTS(SELECT 1 FROM vexel_live.trading_version_retirements t WHERE t.version_id IN (s.id,p.id,e.id,r.id)))
    THEN RAISE EXCEPTION 'Instrument lacks compatible staging product authority'; END IF;
  END LOOP;
  RETURN NEW;
END $$;

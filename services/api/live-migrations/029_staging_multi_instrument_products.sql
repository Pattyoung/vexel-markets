CREATE FUNCTION vexel_live.validate_staging_product_instruments() RETURNS trigger LANGUAGE plpgsql AS $$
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
        AND s.terms->>'method'='linear' AND s.terms->>'quoteCurrency' ~ '^[A-Z]{3}$'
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

CREATE TRIGGER a_validate_staging_product_instruments BEFORE INSERT ON vexel_live.trading_version_activations
FOR EACH ROW EXECUTE FUNCTION vexel_live.validate_staging_product_instruments();
CREATE TRIGGER a_lock_staging_product_instruments BEFORE INSERT ON vexel_live.trading_version_retirements
FOR EACH ROW EXECUTE FUNCTION vexel_live.validate_staging_product_instruments();

CREATE FUNCTION vexel_live.account_commission_terms(account uuid,spec jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT p.terms->'commission' FROM vexel_live.staging_account_configurations c
    JOIN vexel_live.trading_versions p ON p.id=c.policy_id WHERE c.account_id=account),spec->'commission');
$$;

CREATE OR REPLACE FUNCTION vexel_live.account_original_commission(account uuid,spec jsonb,currency text,lots numeric,price numeric)
RETURNS numeric LANGUAGE plpgsql STABLE AS $$
DECLARE charge jsonb;
BEGIN
  charge:=vexel_live.account_commission_terms(account,spec);
  IF charge IS NOT DISTINCT FROM spec->'commission' THEN RETURN vexel_live.original_commission(spec,lots,price); END IF;
  IF NOT vexel_live.fixture_evidence_allowed() OR (NOT spec ? 'fx' AND charge->>'currency' IS DISTINCT FROM currency)
    OR spec->'fx' ? 'exposure'
    OR (charge->>'method'='percent_notional' AND spec->>'method' IS DISTINCT FROM 'linear') THEN RETURN NULL; END IF;
  RETURN vexel_live.original_commission(spec||jsonb_build_object('commission',charge),lots,price);
END $$;

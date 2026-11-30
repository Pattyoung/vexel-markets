CREATE FUNCTION vexel_live.session_quote_matches(spec jsonb,ref_bid numeric,ref_ask numeric,bid numeric,ask numeric,source_at timestamptz)
RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH configured AS (
    SELECT (spec->'pricing'->>'tick')::numeric AS tick,(spec->'pricing'->>'spreadTicks')::numeric AS floor,
      (spec->'pricing'->>'maxSpreadTicks')::numeric AS cap
  ), adjustments AS (
    SELECT coalesce(sum((w."addTicks")::numeric),0) AS extra FROM jsonb_to_recordset(
      CASE WHEN jsonb_typeof(spec->'pricing'->'sessionSpreads')='array'
        THEN spec->'pricing'->'sessionSpreads' ELSE '[]' END) w("from" text,"to" text,"addTicks" text)
    WHERE source_at>=w."from"::timestamptz AND source_at<w."to"::timestamptz
  ), width AS (
    SELECT tick,tick*least(cap,greatest(floor,ceil((ref_ask-ref_bid)/nullif(tick,0)))+extra) AS amount
    FROM configured CROSS JOIN adjustments WHERE tick>0 AND cap>=floor AND floor>0
  )
  SELECT coalesce((SELECT bid=div(ref_bid+ref_ask-amount,2*tick)*tick AND ask=bid+amount FROM width),false)
$$;

-- These grants govern customer-history materialization separately from the
-- durable internal operational observation log.
CREATE TABLE vexel_live.reference_history_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_version_id uuid UNIQUE REFERENCES vexel_live.trading_versions,
  permission_id uuid NOT NULL REFERENCES vexel_live.reference_permissions,
  evidence_reference text NOT NULL CHECK(length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  effective_window tstzrange NOT NULL CHECK(NOT isempty(effective_window) AND NOT lower_inf(effective_window)
    AND NOT upper_inf(effective_window) AND lower_inc(effective_window) AND NOT upper_inc(effective_window)),
  storage_allowed boolean NOT NULL,
  customer_display boolean NOT NULL CHECK(NOT customer_display OR storage_allowed),
  reviewed_by uuid NOT NULL,
  activated_by uuid NOT NULL,
  reviewer_role text GENERATED ALWAYS AS ('policy_reviewer'::text) STORED,
  activator_role text GENERATED ALWAYS AS ('policy_activator'::text) STORED,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(reviewed_by,reviewer_role) REFERENCES vexel_live.identities(id,role),
  FOREIGN KEY(activated_by,activator_role) REFERENCES vexel_live.identities(id,role)
);
CREATE TABLE vexel_live.reference_history_withdrawals (
  grant_id uuid PRIMARY KEY REFERENCES vexel_live.reference_history_grants,
  actor uuid NOT NULL,
  actor_role text GENERATED ALWAYS AS ('policy_activator'::text) STORED,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(actor,actor_role) REFERENCES vexel_live.identities(id,role)
);
CREATE TABLE vexel_live.reference_history_samples (
  observation_id bigint PRIMARY KEY REFERENCES vexel_live.provider_observations,
  history_grant_id uuid NOT NULL REFERENCES vexel_live.reference_history_grants,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
DO $$ DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['reference_history_grants','reference_history_withdrawals','reference_history_samples'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.%I
      FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change()',relation);
    EXECUTE format('REVOKE ALL ON vexel_live.%I FROM PUBLIC',relation);
  END LOOP;
END $$;

CREATE FUNCTION vexel_live.capture_reference_history() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,vexel_live AS $$
BEGIN
  INSERT INTO vexel_live.reference_history_samples(observation_id,history_grant_id)
  SELECT o.id,h.id FROM vexel_live.provider_observations o
  JOIN vexel_live.reference_history_grants h ON h.permission_id=o.permission_id
  JOIN vexel_live.active_reference_permissions p ON p.id=h.permission_id
  WHERE o.id=NEW.observation_id AND o.bid IS NOT NULL AND h.storage_allowed
    AND h.recorded_at<=o.received_at AND h.effective_window @> o.source_at AND h.effective_window @> statement_timestamp()
    AND NOT EXISTS(SELECT 1 FROM vexel_live.reference_history_withdrawals w WHERE w.grant_id=h.id)
  ORDER BY h.recorded_at DESC,h.id LIMIT 1 ON CONFLICT(observation_id) DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION vexel_live.capture_reference_history() FROM PUBLIC;
CREATE TRIGGER capture_reference_history AFTER INSERT ON vexel_live.provider_events
  FOR EACH ROW WHEN (NEW.kind='validated') EXECUTE FUNCTION vexel_live.capture_reference_history();

CREATE FUNCTION vexel_live.apply_staging_history_rights() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,vexel_live AS $$
DECLARE
  proposal vexel_live.trading_versions%ROWTYPE;
  mapping uuid;
BEGIN
  SELECT * INTO STRICT proposal FROM vexel_live.trading_versions WHERE id=NEW.version_id;
  IF proposal.kind<>'history_rights' THEN RETURN NEW; END IF;
  IF proposal.terms->>'staffWorkflow' IS DISTINCT FROM 'staging_v1' OR NOT vexel_live.fixture_evidence_allowed()
  THEN RAISE EXCEPTION 'Isolated history workflow required'; END IF;
  IF TG_TABLE_NAME='trading_version_retirements' THEN
    INSERT INTO vexel_live.reference_history_withdrawals(grant_id,actor,reason)
    SELECT id,NEW.retired_by,NEW.reason FROM vexel_live.reference_history_grants WHERE policy_version_id=proposal.id;
  ELSE
    SELECT p.id INTO mapping FROM vexel_live.active_reference_permissions p
    WHERE p.id::text=proposal.terms->>'permissionId' AND p.instrument_id=proposal.instrument_id
      AND p.effective_window @> proposal.effective_window;
    IF NOT FOUND THEN RAISE EXCEPTION 'History window must be within approved reference permission'; END IF;
    INSERT INTO vexel_live.reference_history_grants(policy_version_id,permission_id,evidence_reference,effective_window,
      storage_allowed,customer_display,reviewed_by,activated_by)
    SELECT proposal.id,mapping,proposal.terms->>'evidenceReference',proposal.effective_window,
      (proposal.terms->>'storageAllowed')::boolean,(proposal.terms->>'customerDisplay')::boolean,r.reviewer,NEW.activated_by
    FROM vexel_live.trading_version_reviews r WHERE r.version_id=proposal.id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION vexel_live.apply_staging_history_rights() FROM PUBLIC;
CREATE TRIGGER materialize_staging_history_rights AFTER INSERT ON vexel_live.trading_version_activations
  FOR EACH ROW EXECUTE FUNCTION vexel_live.apply_staging_history_rights();
CREATE TRIGGER retire_staging_history_rights AFTER INSERT ON vexel_live.trading_version_retirements
  FOR EACH ROW EXECUTE FUNCTION vexel_live.apply_staging_history_rights();

ALTER TABLE vexel_live.identities DROP CONSTRAINT identities_role_check;
ALTER TABLE vexel_live.identities ADD CHECK(role IN ('customer','compliance_reviewer','policy_author','policy_reviewer','policy_activator','support','dealing','finance','operations'));

CREATE TABLE vexel_live.credentials (
  identity_id uuid PRIMARY KEY REFERENCES vexel_live.identities,
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  verified boolean NOT NULL DEFAULT false
);
CREATE TABLE vexel_live.sessions (
  id uuid PRIMARY KEY,
  identity_id uuid NOT NULL REFERENCES vexel_live.identities,
  access_digest text NOT NULL UNIQUE,
  refresh_digest text NOT NULL UNIQUE,
  access_expires timestamptz NOT NULL,
  refresh_expires timestamptz NOT NULL,
  revoked boolean NOT NULL DEFAULT false
);
CREATE TABLE vexel_live.refresh_history (
  digest text PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES vexel_live.sessions
);
CREATE TABLE vexel_live.identity_challenges (
  digest text PRIMARY KEY,
  identity_id uuid NOT NULL REFERENCES vexel_live.identities,
  purpose text NOT NULL CHECK(purpose IN ('verify','reset')),
  expires timestamptz NOT NULL,
  used boolean NOT NULL DEFAULT false
);
CREATE TABLE vexel_live.identity_throttle (
  bucket text PRIMARY KEY,
  attempts integer NOT NULL,
  until timestamptz NOT NULL
);
CREATE TABLE vexel_live.security_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  identity_id uuid REFERENCES vexel_live.identities,
  event text NOT NULL,
  correlation_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE vexel_live.reference_permissions (
  id uuid PRIMARY KEY,
  instrument_id uuid NOT NULL REFERENCES vexel_live.instruments,
  provider text NOT NULL,
  feed text NOT NULL,
  symbol text NOT NULL,
  evidence_reference text NOT NULL CHECK(length(btrim(evidence_reference))>0),
  internal_use boolean NOT NULL CHECK(internal_use),
  customer_display boolean NOT NULL DEFAULT false,
  derived_pricing boolean NOT NULL DEFAULT false,
  derived_display boolean NOT NULL DEFAULT false CHECK(NOT derived_display OR (customer_display AND derived_pricing)),
  effective_window tstzrange NOT NULL CHECK(NOT isempty(effective_window) AND NOT lower_inf(effective_window)
    AND NOT upper_inf(effective_window) AND lower_inc(effective_window) AND NOT upper_inc(effective_window)),
  reviewed_by uuid NOT NULL,
  activated_by uuid NOT NULL,
  reviewer_role text GENERATED ALWAYS AS ('policy_reviewer'::text) STORED,
  activator_role text GENERATED ALWAYS AS ('policy_activator'::text) STORED,
  FOREIGN KEY(reviewed_by,reviewer_role) REFERENCES vexel_live.identities(id,role),
  FOREIGN KEY(activated_by,activator_role) REFERENCES vexel_live.identities(id,role)
);
CREATE TABLE vexel_live.reference_retirements (
  permission_id uuid PRIMARY KEY REFERENCES vexel_live.reference_permissions,
  actor uuid NOT NULL,
  actor_role text GENERATED ALWAYS AS ('policy_activator'::text) STORED,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  retired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(actor,actor_role) REFERENCES vexel_live.identities(id,role)
);
CREATE VIEW vexel_live.active_reference_permissions AS
SELECT p.* FROM vexel_live.reference_permissions p WHERE p.effective_window @> clock_timestamp()
  AND NOT EXISTS (SELECT 1 FROM vexel_live.reference_retirements r WHERE r.permission_id=p.id);
CREATE TABLE vexel_live.provider_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  permission_id uuid NOT NULL REFERENCES vexel_live.reference_permissions,
  delivery_key text NOT NULL UNIQUE,
  epoch uuid NOT NULL,
  source_sequence text,
  source_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  trade_id text,
  bid numeric,
  ask numeric,
  raw jsonb NOT NULL,
  CHECK(trade_id IS NOT NULL OR (bid>0 AND ask>=bid))
);
CREATE TABLE vexel_live.reference_heads (
  permission_id uuid PRIMARY KEY REFERENCES vexel_live.reference_permissions,
  observation_id bigint REFERENCES vexel_live.provider_observations,
  policy_id uuid REFERENCES vexel_live.trading_versions,
  state jsonb NOT NULL,
  indicative_bid numeric,
  indicative_ask numeric,
  valid_until timestamptz
);
CREATE TABLE vexel_live.provider_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  permission_id uuid NOT NULL REFERENCES vexel_live.reference_permissions,
  observation_id bigint REFERENCES vexel_live.provider_observations,
  kind text NOT NULL,
  policy_id uuid REFERENCES vexel_live.trading_versions,
  indicative_bid numeric,
  indicative_ask numeric,
  valid_until timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION vexel_live.restrict_runtime_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user='vexel_live_runtime' AND (NEW.role<>'customer' OR NEW.issuer<>'vexel-local')
  THEN RAISE EXCEPTION 'Customer runtime cannot provision staff identities' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER restrict_runtime_identity BEFORE INSERT ON vexel_live.identities
FOR EACH ROW EXECUTE FUNCTION vexel_live.restrict_runtime_identity();

CREATE FUNCTION vexel_live.retire_reference(permission uuid,reviewer uuid,explanation text,correlation uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,vexel_live AS $$
BEGIN
  PERFORM 1 FROM vexel_live.reference_permissions WHERE id=permission FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO vexel_live.reference_retirements(permission_id,actor,reason)
    VALUES(permission,reviewer,explanation) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO vexel_live.security_events(identity_id,event,correlation_id)
    VALUES(reviewer,'reference_permission_retired',correlation);
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION vexel_live.retire_reference(uuid,uuid,text,uuid) FROM PUBLIC;
DO $$
DECLARE entry text;
BEGIN
  FOREACH entry IN ARRAY ARRAY['security_events','reference_permissions','reference_retirements','provider_observations','provider_events','refresh_history'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.%I
      FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change()',entry);
  END LOOP;
END;
$$;

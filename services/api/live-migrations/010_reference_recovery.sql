CREATE TABLE vexel_live.reference_controls (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  permission_id uuid NOT NULL REFERENCES vexel_live.reference_permissions,
  actor uuid NOT NULL REFERENCES vexel_live.identities,
  action text NOT NULL CHECK(action IN ('suspended','resumed')),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  observation_id bigint REFERENCES vexel_live.provider_observations,
  correlation_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_reference_controls BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.reference_controls
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();
CREATE INDEX reference_control_history ON vexel_live.reference_controls(permission_id,sequence DESC);
CREATE VIEW vexel_live.reference_control_heads AS
SELECT DISTINCT ON(permission_id) permission_id,action,occurred_at FROM vexel_live.reference_controls ORDER BY permission_id,sequence DESC;

CREATE FUNCTION vexel_live.control_reference(permission uuid,staff uuid,requested text,explanation text,correlation uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,vexel_live AS $$
DECLARE
  existing record;
  seen bigint;
BEGIN
  IF requested NOT IN ('suspended','resumed') OR NOT EXISTS (
    SELECT 1 FROM vexel_live.identities WHERE id=staff AND role='operations'
  ) THEN RETURN false; END IF;
  PERFORM 1 FROM vexel_live.reference_permissions WHERE id=permission FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM vexel_live.active_reference_permissions WHERE id=permission) THEN RETURN false; END IF;
  SELECT action,occurred_at INTO existing FROM vexel_live.reference_control_heads WHERE permission_id=permission;
  IF requested='suspended' THEN
    IF existing.action='suspended' THEN RETURN false; END IF;
    UPDATE vexel_live.reference_heads SET state=jsonb_build_object('status','unavailable','reason','staff_suspended','count',0),
      indicative_bid=NULL,indicative_ask=NULL,valid_until=NULL
      WHERE permission_id=permission RETURNING observation_id INTO seen;
  ELSE
    IF existing.action IS DISTINCT FROM 'suspended' THEN RETURN false; END IF;
    SELECT o.id INTO seen FROM vexel_live.reference_heads h JOIN vexel_live.provider_observations o ON o.id=h.observation_id
    JOIN vexel_live.effective_trading_versions s ON s.id=h.policy_id AND s.kind='specification'
    WHERE h.permission_id=permission AND h.state->>'status'='available' AND h.valid_until>clock_timestamp()
      AND o.source_at>existing.occurred_at AND o.received_at>existing.occurred_at;
    IF seen IS NULL THEN RETURN false; END IF;
  END IF;
  INSERT INTO vexel_live.reference_controls(permission_id,actor,action,reason,observation_id,correlation_id)
    VALUES(permission,staff,requested,explanation,seen,correlation);
  INSERT INTO vexel_live.security_events(identity_id,event,correlation_id)
    VALUES(staff,'reference_'||requested,correlation);
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION vexel_live.control_reference(uuid,uuid,text,text,uuid) FROM PUBLIC;

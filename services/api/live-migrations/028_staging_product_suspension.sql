CREATE TABLE vexel_live.staging_product_controls (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  action text NOT NULL CHECK (action IN ('suspend','resume')),
  actor uuid NOT NULL,
  actor_role text GENERATED ALWAYS AS ('policy_activator'::text) STORED,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 255),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(actor,actor_role) REFERENCES vexel_live.identities(id,role)
);
CREATE INDEX staging_product_controls_latest ON vexel_live.staging_product_controls(product_id,id DESC);
REVOKE ALL ON vexel_live.staging_product_controls FROM PUBLIC;
CREATE TRIGGER immutable_product_controls BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_product_controls
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

CREATE VIEW vexel_live.staging_product_heads AS
SELECT DISTINCT ON(product_id) product_id,action,actor,reason,recorded_at
FROM vexel_live.staging_product_controls ORDER BY product_id,id DESC;
REVOKE ALL ON vexel_live.staging_product_heads FROM PUBLIC;

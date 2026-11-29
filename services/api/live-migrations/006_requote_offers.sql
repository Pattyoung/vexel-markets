ALTER TABLE vexel_live.orders DROP CONSTRAINT orders_decision_check;
ALTER TABLE vexel_live.orders ADD CHECK(decision IN ('filled','rejected','requote'));

CREATE TABLE vexel_live.requote_offers (
  id uuid PRIMARY KEY,
  original_order_id uuid NOT NULL UNIQUE REFERENCES vexel_live.orders,
  quote_id uuid NOT NULL REFERENCES vexel_live.quotes,
  policy_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  price numeric NOT NULL CHECK(price>0),
  offered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK(expires_at>offered_at)
);
CREATE TABLE vexel_live.requote_resolutions (
  offer_id uuid PRIMARY KEY REFERENCES vexel_live.requote_offers,
  decision text NOT NULL CHECK(decision IN ('accepted','rejected')),
  accepted_order_id uuid UNIQUE REFERENCES vexel_live.orders,
  actor uuid NOT NULL REFERENCES vexel_live.identities,
  resolved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((decision='accepted')=(accepted_order_id IS NOT NULL))
);
CREATE FUNCTION vexel_live.check_requote_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vexel_live.requote_offers f JOIN vexel_live.orders original ON original.id=f.original_order_id
    LEFT JOIN vexel_live.orders accepted ON accepted.id=NEW.accepted_order_id
    WHERE f.id=NEW.offer_id AND original.customer_id=NEW.actor AND f.expires_at>clock_timestamp()
      AND (NEW.decision='rejected' OR (accepted.customer_id=NEW.actor
        AND accepted.account_id=original.account_id AND accepted.instrument_id=original.instrument_id
        AND accepted.quote_id=f.quote_id AND accepted.decision='filled'
        AND accepted.request->>'acceptedOfferId'=f.id::text AND (accepted.request->>'price')::numeric=f.price
        AND accepted.request->>'side'=original.request->>'side' AND accepted.request->>'lots'=original.request->>'lots'
        AND accepted.request->>'positionId' IS NOT DISTINCT FROM original.request->>'positionId'))
  ) THEN RAISE EXCEPTION 'Requote resolution is expired or inconsistent'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER validate_requote_resolution BEFORE INSERT ON vexel_live.requote_resolutions
FOR EACH ROW EXECUTE FUNCTION vexel_live.check_requote_resolution();
CREATE TRIGGER immutable_requotes BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.requote_offers
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();
CREATE TRIGGER immutable_requote_resolutions BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.requote_resolutions
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();
REVOKE ALL ON vexel_live.requote_offers,vexel_live.requote_resolutions FROM PUBLIC;

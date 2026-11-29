CREATE TABLE vexel.trading_versions (
  id uuid PRIMARY KEY,
  instrument_id uuid NOT NULL REFERENCES vexel.instruments,
  kind text NOT NULL CHECK (kind IN ('specification','entitlement','execution','risk')),
  terms jsonb NOT NULL CHECK (jsonb_typeof(terms)='object'),
  effective_from timestamptz NOT NULL,
  effective_to timestamptz NOT NULL CHECK (effective_to > effective_from),
  proposed_by uuid NOT NULL REFERENCES vexel.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id,instrument_id,kind)
);
CREATE TABLE vexel.trading_version_reviews (
  version_id uuid PRIMARY KEY REFERENCES vexel.trading_versions,
  reviewer uuid NOT NULL REFERENCES vexel.users,
  reason text NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE vexel.trading_version_activations (
  version_id uuid PRIMARY KEY REFERENCES vexel.trading_version_reviews,
  instrument_id uuid NOT NULL,
  kind text NOT NULL,
  effective_window tstzrange NOT NULL,
  activated_by uuid NOT NULL REFERENCES vexel.users,
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (version_id,instrument_id,kind) REFERENCES vexel.trading_versions(id,instrument_id,kind)
);
CREATE TABLE vexel.trading_version_retirements (
  version_id uuid PRIMARY KEY REFERENCES vexel.trading_version_activations,
  retired_by uuid NOT NULL REFERENCES vexel.users,
  retired_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE VIEW vexel.effective_trading_versions AS
SELECT v.* FROM vexel.trading_versions v JOIN vexel.trading_version_activations a ON a.version_id=v.id
WHERE a.effective_window @> statement_timestamp()
  AND NOT EXISTS (SELECT 1 FROM vexel.trading_version_retirements r WHERE r.version_id=v.id);

CREATE FUNCTION vexel.guard_trading_version_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal vexel.trading_versions%ROWTYPE;
BEGIN
  SELECT * INTO STRICT proposal FROM vexel.trading_versions WHERE id=NEW.version_id;
  IF TG_TABLE_NAME='trading_version_reviews' THEN
    IF NEW.reviewer=proposal.proposed_by THEN RAISE EXCEPTION 'Reviewer must differ from proposer'; END IF;
  ELSE
    PERFORM 1 FROM vexel.instruments WHERE id=proposal.instrument_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM vexel.trading_version_activations a WHERE a.instrument_id=proposal.instrument_id
      AND a.kind=proposal.kind AND a.effective_window && NEW.effective_window
      AND NOT EXISTS (SELECT 1 FROM vexel.trading_version_retirements r WHERE r.version_id=a.version_id))
    THEN RAISE EXCEPTION 'Effective policies overlap'; END IF;
    IF NEW.activated_by IN (proposal.proposed_by,(SELECT reviewer FROM vexel.trading_version_reviews WHERE version_id=NEW.version_id))
    OR NEW.effective_window <> tstzrange(proposal.effective_from,proposal.effective_to,'[)')
    OR proposal.effective_to <= clock_timestamp()
  THEN RAISE EXCEPTION 'Invalid policy activation'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER review_authority BEFORE INSERT ON vexel.trading_version_reviews
FOR EACH ROW EXECUTE FUNCTION vexel.guard_trading_version_transition();
CREATE TRIGGER activation_authority BEFORE INSERT ON vexel.trading_version_activations
FOR EACH ROW EXECUTE FUNCTION vexel.guard_trading_version_transition();

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['trading_versions','trading_version_reviews','trading_version_activations','trading_version_retirements']
  LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.%I FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change()',relation);
  END LOOP;
END;
$$;

ALTER TABLE vexel.order_decisions ADD COLUMN contract_version_id uuid REFERENCES vexel.trading_versions,
  ADD COLUMN entitlement_version_id uuid REFERENCES vexel.trading_versions,
  ADD COLUMN execution_policy_version_id uuid REFERENCES vexel.trading_versions,
  ADD COLUMN risk_policy_version_id uuid REFERENCES vexel.trading_versions;
CREATE TABLE vexel.requote_offers (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES vexel.order_decisions,
  quote_id uuid NOT NULL REFERENCES vexel.broker_quotes,
  price numeric NOT NULL CHECK (price>0),
  position_id uuid,
  specification_id uuid NOT NULL REFERENCES vexel.trading_versions,
  entitlement_id uuid NOT NULL REFERENCES vexel.trading_versions,
  policy_id uuid NOT NULL REFERENCES vexel.trading_versions,
  risk_id uuid NOT NULL REFERENCES vexel.trading_versions,
  offered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at>offered_at)
);
CREATE TABLE vexel.requote_resolutions (
  offer_id uuid PRIMARY KEY REFERENCES vexel.requote_offers,
  actor_id uuid NOT NULL REFERENCES vexel.users,
  outcome text NOT NULL CHECK (outcome IN ('accepted','rejected','unavailable')),
  accepted_order_id uuid UNIQUE REFERENCES vexel.order_decisions,
  resolved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((outcome='accepted')=(accepted_order_id IS NOT NULL))
);
CREATE TRIGGER immutable_requotes BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.requote_offers
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_requote_resolutions BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.requote_resolutions
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();


ALTER TABLE vexel.execution_fills ADD COLUMN risk_version_id uuid REFERENCES vexel.trading_versions;
CREATE FUNCTION vexel.check_governed_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel.order_decisions o WHERE o.id=NEW.order_id AND (
    (o.risk_policy_version_id IS NULL AND NEW.risk_version_id IS NULL)
    OR (o.risk_policy_version_id=NEW.risk_version_id AND o.contract_version_id=NEW.contract_version
      AND o.execution_policy_version_id=NEW.execution_policy_version AND o.entitlement_version_id=NEW.entitlement_version)
  )) THEN RAISE EXCEPTION 'Governed fill does not match order authority' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER governed_execution BEFORE INSERT ON vexel.execution_fills
FOR EACH ROW EXECUTE FUNCTION vexel.check_governed_execution();


CREATE FUNCTION vexel.guard_requote_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel.requote_offers r
    JOIN vexel.order_decisions original ON original.id=r.order_id
    LEFT JOIN vexel.order_decisions accepted ON accepted.id=NEW.accepted_order_id
    LEFT JOIN vexel.execution_fills fill ON fill.order_id=accepted.id
    WHERE r.id=NEW.offer_id AND original.actor_id=NEW.actor_id
      AND (NEW.outcome<>'accepted' OR (r.expires_at>clock_timestamp() AND accepted.actor_id=original.actor_id
        AND accepted.account_id=original.account_id AND accepted.instrument_id=original.instrument_id
        AND accepted.side=original.side AND accepted.lots=original.lots AND fill.position_id=coalesce(r.position_id,fill.position_id)
        AND fill.quote_id=r.quote_id AND fill.price=r.price AND fill.contract_version=r.specification_id
        AND fill.entitlement_version=r.entitlement_id AND fill.execution_policy_version=r.policy_id AND fill.risk_version_id=r.risk_id)))
  THEN RAISE EXCEPTION 'Requote resolution does not match offer' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER require_requote_evidence BEFORE INSERT ON vexel.requote_resolutions
FOR EACH ROW EXECUTE FUNCTION vexel.guard_requote_resolution();

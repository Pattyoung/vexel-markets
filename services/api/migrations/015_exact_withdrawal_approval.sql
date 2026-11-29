ALTER TABLE vexel.crypto_signing_intents ADD COLUMN review_id uuid UNIQUE;
ALTER TABLE vexel.crypto_withdrawal_decisions ADD COLUMN review_id uuid
  REFERENCES vexel.crypto_signing_intents(review_id);

DROP TRIGGER crypto_manual_signing_intent ON vexel.crypto_signing_intents;
ALTER TABLE vexel.crypto_signing_intents DROP CONSTRAINT crypto_signing_intents_network_signer_nonce_key;

CREATE FUNCTION vexel.require_exact_withdrawal_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vexel.crypto_withdrawal_decisions d
    JOIN vexel.crypto_signing_intents i ON i.withdrawal_id=d.withdrawal_id AND i.review_id=d.review_id
    WHERE d.withdrawal_id=NEW.withdrawal_id AND d.decision='approved'
      AND i.network=NEW.network AND i.signer=NEW.signer AND i.nonce=NEW.nonce
  ) THEN RAISE EXCEPTION 'Exact manual review required' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER crypto_exact_manual_signed BEFORE INSERT ON vexel.crypto_withdrawal_signed
FOR EACH ROW EXECUTE FUNCTION vexel.require_exact_withdrawal_review();

CREATE FUNCTION vexel.check_withdrawal_review_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.decision='approved' AND NOT EXISTS (
    SELECT 1 FROM vexel.crypto_signing_intents i JOIN vexel.crypto_withdrawals w ON w.id=i.withdrawal_id
    JOIN vexel.users u ON u.id=NEW.actor_id AND u.role='operations' AND u.status='active'
    WHERE i.withdrawal_id=NEW.withdrawal_id AND i.review_id=NEW.review_id AND w.actor_id<>NEW.actor_id
  ) THEN RAISE EXCEPTION 'Approval must bind the exact withdrawal review' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER crypto_exact_review_decision BEFORE INSERT ON vexel.crypto_withdrawal_decisions
FOR EACH ROW EXECUTE FUNCTION vexel.check_withdrawal_review_decision();

ALTER TABLE vexel.finance_versions DROP CONSTRAINT finance_versions_kind_check;
ALTER TABLE vexel.finance_versions ADD CONSTRAINT finance_versions_kind_check CHECK(kind IN (
  'currency','conversion','entitlement','correction','chart','commission','financing','residual',
  'accounting_assignment','payment_entitlement','rollover_runner','charge_correction','cash_refund',
  'crypto_network','crypto_asset','crypto_wallet','crypto_valuation'));

CREATE TABLE vexel.crypto_addresses (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel.accounting_assignments,
  network text NOT NULL,
  wallet_version uuid NOT NULL REFERENCES vexel.finance_versions,
  address text NOT NULL CHECK(address ~ '^0x[0-9a-f]{40}$'),
  derivation_index integer NOT NULL CHECK(derivation_index>=0),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(address),
  UNIQUE(wallet_version,derivation_index),
  UNIQUE(account_id,network,wallet_version)
);
CREATE TABLE vexel.crypto_deposits (
  id uuid PRIMARY KEY,
  network text NOT NULL,
  network_version uuid NOT NULL REFERENCES vexel.finance_versions,
  asset_version uuid NOT NULL REFERENCES vexel.finance_versions,
  address_id uuid NOT NULL REFERENCES vexel.crypto_addresses,
  tx_hash text NOT NULL CHECK(tx_hash ~ '^0x[0-9a-f]{64}$'),
  transfer_index integer NOT NULL CHECK(transfer_index>=-1),
  atomic_units numeric(78,0) NOT NULL CHECK(atomic_units>0),
  detected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(network,tx_hash,transfer_index)
);
CREATE TABLE vexel.crypto_deposit_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  deposit_id uuid NOT NULL REFERENCES vexel.crypto_deposits,
  block_hash text NOT NULL CHECK(block_hash ~ '^0x[0-9a-f]{64}$'),
  block_height bigint NOT NULL CHECK(block_height>=0),
  confirmations integer NOT NULL CHECK(confirmations>=0),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX crypto_deposit_observation_latest ON vexel.crypto_deposit_observations(deposit_id,id DESC);
CREATE TABLE vexel.crypto_deposit_credits (
  deposit_id uuid PRIMARY KEY REFERENCES vexel.crypto_deposits,
  payment_id uuid UNIQUE NOT NULL REFERENCES vexel.payment_evidence,
  observation_id bigint NOT NULL REFERENCES vexel.crypto_deposit_observations,
  valuation_version uuid NOT NULL REFERENCES vexel.finance_versions,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE vexel.crypto_chain_alerts (
  deposit_id uuid NOT NULL REFERENCES vexel.crypto_deposits,
  reason text NOT NULL CHECK(reason IN ('canonical_block_changed','confirmed_transfer_unavailable')),
  first_observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(deposit_id,reason)
);

CREATE TABLE vexel.crypto_withdrawals (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel.accounting_assignments,
  actor_id uuid NOT NULL REFERENCES vexel.users,
  request_key text NOT NULL,
  network text NOT NULL,
  network_version uuid NOT NULL REFERENCES vexel.finance_versions,
  asset_version uuid NOT NULL REFERENCES vexel.finance_versions,
  valuation_version uuid NOT NULL REFERENCES vexel.finance_versions,
  destination text NOT NULL CHECK(destination ~ '^0x[0-9a-f]{40}$'),
  atomic_units numeric(78,0) NOT NULL CHECK(atomic_units>0),
  currency text NOT NULL,
  reserved_amount vexel.amount NOT NULL,
  fingerprint text NOT NULL,
  valuation jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(actor_id,request_key),
  FOREIGN KEY(account_id,currency) REFERENCES vexel.trading_accounts(id,currency)
);
CREATE TABLE vexel.crypto_withdrawal_decisions (
  withdrawal_id uuid PRIMARY KEY REFERENCES vexel.crypto_withdrawals,
  actor_id uuid NOT NULL REFERENCES vexel.users,
  decision text NOT NULL CHECK(decision IN ('approved','rejected')),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE vexel.crypto_withdrawal_signed (
  withdrawal_id uuid PRIMARY KEY REFERENCES vexel.crypto_withdrawals,
  network text NOT NULL,
  signer text NOT NULL,
  nonce bigint NOT NULL CHECK(nonce>=0),
  tx_hash text NOT NULL UNIQUE,
  raw_transaction text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(network,signer,nonce)
);
CREATE TABLE vexel.crypto_withdrawal_settlements (
  withdrawal_id uuid PRIMARY KEY REFERENCES vexel.crypto_withdrawals,
  payment_id uuid UNIQUE NOT NULL REFERENCES vexel.payment_evidence,
  block_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE VIEW vexel.crypto_reserved_balances AS
SELECT w.account_id,sum(w.reserved_amount) AS reserved
FROM vexel.crypto_withdrawals w LEFT JOIN vexel.crypto_withdrawal_decisions d ON d.withdrawal_id=w.id
LEFT JOIN vexel.crypto_withdrawal_settlements s ON s.withdrawal_id=w.id
LEFT JOIN vexel.payment_consumptions c ON c.payment_id=s.payment_id
WHERE c.payment_id IS NULL AND d.decision IS DISTINCT FROM 'rejected' GROUP BY w.account_id;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['crypto_addresses','crypto_deposits','crypto_deposit_observations','crypto_deposit_credits',
    'crypto_chain_alerts','crypto_withdrawals','crypto_withdrawal_decisions','crypto_withdrawal_signed','crypto_withdrawal_settlements']
  LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.%I FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change()',r);
  END LOOP;
END;
$$;


CREATE TABLE vexel.crypto_signing_intents (
  withdrawal_id uuid PRIMARY KEY REFERENCES vexel.crypto_withdrawals,
  wallet_version uuid NOT NULL REFERENCES vexel.finance_versions,
  network text NOT NULL,
  signer text NOT NULL,
  nonce bigint NOT NULL CHECK(nonce>=0),
  unsigned_transaction text NOT NULL,
  maximum_fee_units numeric(78,0) NOT NULL CHECK(maximum_fee_units>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(network,signer,nonce)
);
CREATE TRIGGER immutable_signing_intents BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.crypto_signing_intents
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE VIEW vexel.crypto_settlement_exceptions AS
SELECT d.id AS source_id,'deposit'::text AS direction
FROM vexel.crypto_deposit_credits c JOIN vexel.crypto_deposits d ON d.id=c.deposit_id
JOIN vexel.crypto_addresses a ON a.id=d.address_id JOIN vexel.payment_evidence p ON p.id=c.payment_id
JOIN vexel.crypto_deposit_observations o ON o.id=c.observation_id
WHERE o.deposit_id<>d.id OR p.direction<>'deposit' OR p.account_id<>a.account_id OR p.network<>d.network
  OR p.blockchain_transaction<>d.tx_hash OR p.evidence->>'blockHash'<>o.block_hash
UNION ALL
SELECT w.id,'withdrawal' FROM vexel.crypto_withdrawal_settlements s JOIN vexel.crypto_withdrawals w ON w.id=s.withdrawal_id
JOIN vexel.payment_evidence p ON p.id=s.payment_id JOIN vexel.crypto_withdrawal_signed t ON t.withdrawal_id=w.id
WHERE p.direction<>'withdrawal' OR p.account_id<>w.account_id OR p.network<>w.network
  OR p.blockchain_transaction<>t.tx_hash OR p.amount<>w.reserved_amount;


CREATE FUNCTION vexel.require_manual_crypto_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel.crypto_withdrawal_decisions d JOIN vexel.crypto_withdrawals w ON w.id=d.withdrawal_id
    JOIN vexel.users u ON u.id=d.actor_id AND u.role='operations'
    WHERE d.withdrawal_id=NEW.withdrawal_id AND d.decision='approved' AND d.actor_id<>w.actor_id)
  THEN RAISE EXCEPTION 'Manual operations approval is required' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER crypto_manual_signing_intent BEFORE INSERT ON vexel.crypto_signing_intents
FOR EACH ROW EXECUTE FUNCTION vexel.require_manual_crypto_approval();
CREATE TRIGGER crypto_manual_signed BEFORE INSERT ON vexel.crypto_withdrawal_signed
FOR EACH ROW EXECUTE FUNCTION vexel.require_manual_crypto_approval();

CREATE TABLE vexel.crypto_withdrawal_broadcasts (
  withdrawal_id uuid PRIMARY KEY REFERENCES vexel.crypto_withdrawal_signed(withdrawal_id),
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_crypto_broadcasts BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.crypto_withdrawal_broadcasts
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE FUNCTION vexel.require_native_payment_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proof vexel.payment_evidence%ROWTYPE;
BEGIN
  SELECT * INTO STRICT proof FROM vexel.payment_evidence WHERE id=NEW.payment_id;
  IF proof.provider<>'vexel-native' THEN RETURN NEW; END IF;
  IF (proof.direction='deposit' AND NOT EXISTS (
      SELECT 1 FROM vexel.crypto_deposit_credits c JOIN vexel.crypto_deposits d ON d.id=c.deposit_id
      JOIN vexel.crypto_deposit_observations o ON o.id=c.observation_id AND o.deposit_id=d.id
      JOIN vexel.crypto_addresses a ON a.id=d.address_id JOIN vexel.finance_versions n ON n.id=d.network_version
      JOIN vexel.finance_versions v ON v.id=d.asset_version
      WHERE c.payment_id=proof.id AND a.account_id=proof.account_id AND d.network=proof.network AND d.tx_hash=proof.blockchain_transaction
        AND o.confirmations>=(n.terms->>'confirmations')::integer AND d.atomic_units>=(v.terms->>'minimum')::numeric
        AND d.id::text=proof.evidence->>'depositId' AND o.block_hash=proof.evidence->>'blockHash'
        AND d.atomic_units::text=proof.evidence->>'atomicUnits' AND c.valuation_version::text=proof.evidence->'valuation'->>'id'
        AND (proof.evidence->'valuation'->>'amount')::numeric=proof.amount
        AND NOT EXISTS (SELECT 1 FROM vexel.crypto_chain_alerts x WHERE x.deposit_id=d.id)))
    OR (proof.direction='withdrawal' AND NOT EXISTS (
      SELECT 1 FROM vexel.crypto_withdrawal_settlements s JOIN vexel.crypto_withdrawals w ON w.id=s.withdrawal_id
      JOIN vexel.crypto_withdrawal_signed t ON t.withdrawal_id=w.id
      JOIN vexel.crypto_withdrawal_decisions d ON d.withdrawal_id=w.id AND d.decision='approved'
      WHERE s.payment_id=proof.id AND w.account_id=proof.account_id AND w.currency=proof.currency AND w.reserved_amount=proof.amount
        AND w.network=proof.network AND t.tx_hash=proof.blockchain_transaction AND s.block_hash=proof.evidence->>'blockHash'))
    OR proof.direction NOT IN ('deposit','withdrawal')
  THEN RAISE EXCEPTION 'Native payment lacks canonical settlement evidence' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER native_source_guard BEFORE INSERT ON vexel.payment_consumptions
FOR EACH ROW EXECUTE FUNCTION vexel.require_native_payment_source();


CREATE TABLE vexel.crypto_withdrawal_pauses (
  network_version uuid PRIMARY KEY REFERENCES vexel.finance_versions,
  actor_id uuid NOT NULL REFERENCES vexel.users,
  reason text NOT NULL,
  paused_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_crypto_pauses BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.crypto_withdrawal_pauses
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();


CREATE TABLE vexel.crypto_block_scans (
  network text NOT NULL,
  height bigint NOT NULL CHECK(height>=0),
  block_hash text NOT NULL CHECK(block_hash ~ '^0x[0-9a-f]{64}$'),
  scanned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(network,height,block_hash)
);
CREATE TRIGGER immutable_block_scans BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.crypto_block_scans
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();


CREATE TABLE vexel.crypto_network_identities (
  network text PRIMARY KEY,
  chain_id text NOT NULL,
  genesis_hash text NOT NULL CHECK(genesis_hash ~ '^0x[0-9a-f]{64}$'),
  UNIQUE(chain_id,genesis_hash)
);
CREATE TABLE vexel.crypto_public_branches (
  wallet_version uuid PRIMARY KEY REFERENCES vexel.finance_activations(version_id),
  public_branch text NOT NULL UNIQUE
);
CREATE TRIGGER immutable_network_identities BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.crypto_network_identities
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_public_branches BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.crypto_public_branches
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE FUNCTION vexel.register_crypto_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v vexel.finance_versions%ROWTYPE;
BEGIN
  SELECT * INTO STRICT v FROM vexel.finance_versions WHERE id=NEW.version_id;
  IF v.kind='crypto_network' THEN
    IF v.terms->>'family' IS DISTINCT FROM 'evm' OR v.terms->>'environment' IS DISTINCT FROM 'local_test'
      OR coalesce(v.terms->>'chainId','') NOT IN ('1337','31337')
    THEN RAISE EXCEPTION 'Unsupported local chain identity' USING ERRCODE='23514'; END IF;
    INSERT INTO vexel.crypto_network_identities (network,chain_id,genesis_hash)
    VALUES (v.scope,v.terms->>'chainId',v.terms->>'genesisHash') ON CONFLICT (network) DO NOTHING;
    IF NOT EXISTS (SELECT 1 FROM vexel.crypto_network_identities i WHERE i.network=v.scope AND
      i.chain_id=v.terms->>'chainId' AND i.genesis_hash=v.terms->>'genesisHash')
    THEN RAISE EXCEPTION 'Network identity cannot change' USING ERRCODE='23514'; END IF;
  ELSIF v.kind='crypto_wallet' THEN
    IF coalesce(v.terms->>'xpub','') !~ '^xpub[1-9A-HJ-NP-Za-km-z]{107}$'
    THEN RAISE EXCEPTION 'Public derivation branch is required' USING ERRCODE='23514'; END IF;
    INSERT INTO vexel.crypto_public_branches (wallet_version,public_branch) VALUES (v.id,v.terms->>'xpub');
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER crypto_identity_activation AFTER INSERT ON vexel.finance_activations FOR EACH ROW EXECUTE FUNCTION vexel.register_crypto_identity();


CREATE TABLE vexel.crypto_withdrawal_failures (
  withdrawal_id uuid PRIMARY KEY REFERENCES vexel.crypto_withdrawal_signed(withdrawal_id),
  block_hash text NOT NULL CHECK(block_hash ~ '^0x[0-9a-f]{64}$'),
  network_fee_units numeric(78,0) NOT NULL CHECK(network_fee_units>=0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_crypto_failures BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.crypto_withdrawal_failures
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE OR REPLACE VIEW vexel.crypto_reserved_balances AS
SELECT w.account_id,sum(w.reserved_amount) AS reserved
FROM vexel.crypto_withdrawals w LEFT JOIN vexel.crypto_withdrawal_decisions d ON d.withdrawal_id=w.id
LEFT JOIN vexel.crypto_withdrawal_settlements s ON s.withdrawal_id=w.id
LEFT JOIN vexel.payment_consumptions c ON c.payment_id=s.payment_id
LEFT JOIN vexel.crypto_withdrawal_failures f ON f.withdrawal_id=w.id
WHERE c.payment_id IS NULL AND f.withdrawal_id IS NULL AND d.decision IS DISTINCT FROM 'rejected'
GROUP BY w.account_id;

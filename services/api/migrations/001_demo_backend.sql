CREATE DOMAIN vexel.amount AS numeric
  CHECK (VALUE > 0 AND VALUE <= 9999999999999999.99 AND scale(VALUE) <= 2);

CREATE TABLE vexel.users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('customer','operations','finance','catalog','auditor')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  totp_secret text,
  mfa_last_step bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((role = 'customer') = (totp_secret IS NULL))
);
CREATE TABLE vexel.customers (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE REFERENCES vexel.users,
  status text NOT NULL DEFAULT 'eligible' CHECK (status IN ('eligible','restricted')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE vexel.sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES vexel.users,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON vexel.sessions (user_id);

CREATE TABLE vexel.trading_accounts (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES vexel.customers,
  currency text NOT NULL CHECK (currency = 'USD'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','restricted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id,currency)
);
CREATE INDEX trading_accounts_customer ON vexel.trading_accounts (customer_id);

CREATE TABLE vexel.instruments (
  id uuid PRIMARY KEY,
  symbol text NOT NULL UNIQUE,
  name text NOT NULL,
  asset_class text NOT NULL CHECK (asset_class IN ('forex','metals','energies','indices','stocks','crypto')),
  base_currency text NOT NULL,
  quote_currency text NOT NULL,
  listed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vexel.audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES vexel.users,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id uuid NOT NULL,
  correlation_id uuid NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vexel.ledger_accounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book text NOT NULL,
  currency text NOT NULL CHECK (currency = 'USD'),
  code text NOT NULL,
  trading_account_id uuid,
  FOREIGN KEY (trading_account_id,currency) REFERENCES vexel.trading_accounts (id,currency),
  UNIQUE (id,book,currency),
  CHECK (
    (book = 'customer' AND code = 'virtual_liability' AND trading_account_id IS NOT NULL)
    OR (book = 'customer' AND code = 'virtual_control' AND trading_account_id IS NULL)
    OR (book = 'broker' AND code IN ('virtual_settlement','virtual_offset') AND trading_account_id IS NULL)
  )
);
CREATE UNIQUE INDEX ledger_control_unique ON vexel.ledger_accounts (book,currency,code) WHERE trading_account_id IS NULL;
CREATE UNIQUE INDEX ledger_liability_unique ON vexel.ledger_accounts (trading_account_id) WHERE trading_account_id IS NOT NULL;
INSERT INTO vexel.ledger_accounts (book,currency,code) VALUES
  ('customer','USD','virtual_control'),
  ('broker','USD','virtual_settlement'),
  ('broker','USD','virtual_offset');

CREATE TABLE vexel.operations (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('deposit','withdrawal','transfer')),
  actor_id uuid NOT NULL REFERENCES vexel.users,
  source_id uuid,
  destination_id uuid,
  currency text NOT NULL CHECK (currency = 'USD'),
  amount vexel.amount NOT NULL,
  request_key text NOT NULL,
  fingerprint text NOT NULL,
  correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (actor_id,request_key),
  UNIQUE (id,currency),
  FOREIGN KEY (source_id,currency) REFERENCES vexel.trading_accounts (id,currency),
  FOREIGN KEY (destination_id,currency) REFERENCES vexel.trading_accounts (id,currency),
  CHECK ((kind = 'deposit' AND source_id IS NULL AND destination_id IS NOT NULL)
    OR (kind = 'withdrawal' AND source_id IS NOT NULL AND destination_id IS NULL)
    OR (kind = 'transfer' AND source_id IS NOT NULL AND destination_id IS NOT NULL AND source_id <> destination_id))
);
CREATE INDEX operations_source ON vexel.operations (source_id,created_at DESC,id DESC);
CREATE INDEX operations_destination ON vexel.operations (destination_id,created_at DESC,id DESC);

CREATE TABLE vexel.journals (
  id uuid PRIMARY KEY,
  operation_id uuid NOT NULL,
  book text NOT NULL CHECK (book IN ('customer','broker')),
  currency text NOT NULL,
  posting_policy text NOT NULL DEFAULT 'demo-virtual-v1' CHECK (posting_policy = 'demo-virtual-v1'),
  created_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (operation_id,currency) REFERENCES vexel.operations (id,currency),
  UNIQUE (id,book,currency),
  UNIQUE (operation_id,book)
);
CREATE TABLE vexel.ledger_entries (
  journal_id uuid NOT NULL,
  line_no smallint NOT NULL CHECK (line_no > 0),
  ledger_account_id bigint NOT NULL,
  book text NOT NULL,
  currency text NOT NULL,
  side text NOT NULL CHECK (side IN ('debit','credit')),
  amount vexel.amount NOT NULL,
  PRIMARY KEY (journal_id,line_no),
  FOREIGN KEY (journal_id,book,currency) REFERENCES vexel.journals (id,book,currency),
  FOREIGN KEY (ledger_account_id,book,currency) REFERENCES vexel.ledger_accounts (id,book,currency)
);
CREATE INDEX ledger_entries_account ON vexel.ledger_entries (ledger_account_id);

CREATE FUNCTION vexel.reject_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Financial and audit history is append-only' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER immutable_operations BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.operations
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_journals BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.journals
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_entries BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_ledger_accounts BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.ledger_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE FUNCTION vexel.guard_journal_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'journals' THEN
    NEW.created_xid := pg_current_xact_id();
  ELSIF NOT EXISTS (
    SELECT 1 FROM vexel.journals j WHERE j.id = NEW.journal_id AND j.created_xid = pg_current_xact_id()
  ) THEN
    RAISE EXCEPTION 'Cannot add entries to a posted journal' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER journal_transaction BEFORE INSERT ON vexel.journals FOR EACH ROW
  EXECUTE FUNCTION vexel.guard_journal_transaction();
CREATE TRIGGER entry_transaction BEFORE INSERT ON vexel.ledger_entries FOR EACH ROW
  EXECUTE FUNCTION vexel.guard_journal_transaction();

CREATE FUNCTION vexel.check_operation_posting() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  operation_key uuid;
  op vexel.operations%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME = 'operations' THEN
    operation_key := NEW.id;
  ELSE
    operation_key := NEW.operation_id;
  END IF;
  SELECT * INTO STRICT op FROM vexel.operations WHERE id = operation_key;

  IF (SELECT count(*) FROM vexel.journals WHERE operation_id = op.id)
       <> (CASE WHEN op.kind = 'transfer' THEN 1 ELSE 2 END)
     OR NOT EXISTS (SELECT 1 FROM vexel.journals WHERE operation_id = op.id AND book = 'customer')
     OR (op.kind = 'transfer' AND EXISTS (
       SELECT 1 FROM vexel.journals WHERE operation_id = op.id AND book = 'broker'
     ))
     OR EXISTS (
       SELECT 1 FROM vexel.journals j
       LEFT JOIN vexel.ledger_entries e ON e.journal_id = j.id
       WHERE j.operation_id = op.id GROUP BY j.id
       HAVING count(e.line_no) <> 2
          OR coalesce(sum(e.amount) FILTER (WHERE e.side = 'debit'),0) <> op.amount
          OR coalesce(sum(e.amount) FILTER (WHERE e.side = 'credit'),0) <> op.amount
     )
     OR EXISTS (
       SELECT 1 FROM vexel.journals j JOIN vexel.ledger_entries e ON e.journal_id = j.id
       JOIN vexel.ledger_accounts a ON a.id = e.ledger_account_id
       WHERE j.operation_id = op.id AND NOT coalesce(
         CASE
           WHEN j.book = 'broker' AND e.side = 'debit' THEN a.code = CASE WHEN op.kind = 'deposit' THEN 'virtual_settlement' ELSE 'virtual_offset' END
           WHEN j.book = 'broker' THEN a.code = CASE WHEN op.kind = 'deposit' THEN 'virtual_offset' ELSE 'virtual_settlement' END
           WHEN e.side = 'debit' AND op.kind = 'deposit' THEN a.code = 'virtual_control'
           WHEN e.side = 'credit' AND op.kind = 'withdrawal' THEN a.code = 'virtual_control'
           WHEN e.side = 'debit' THEN a.trading_account_id = op.source_id
           ELSE a.trading_account_id = op.destination_id
         END,false)
     )
  THEN
    RAISE EXCEPTION 'Operation does not match a complete balanced posting' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER operation_complete AFTER INSERT ON vexel.operations DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION vexel.check_operation_posting();
CREATE CONSTRAINT TRIGGER journal_complete AFTER INSERT ON vexel.journals DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION vexel.check_operation_posting();

CREATE VIEW vexel.account_balances AS
SELECT a.trading_account_id AS account_id, a.currency,
       coalesce(sum(CASE WHEN e.side = 'credit' THEN e.amount ELSE -e.amount END),0) AS balance
FROM vexel.ledger_accounts a LEFT JOIN vexel.ledger_entries e ON e.ledger_account_id = a.id
WHERE a.book = 'customer' AND a.code = 'virtual_liability'
GROUP BY a.trading_account_id,a.currency;

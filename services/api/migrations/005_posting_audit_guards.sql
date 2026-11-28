-- Keep every financial writer on the same account locks and ownership boundary.
CREATE FUNCTION vexel.lock_operation_accounts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM a.id
  FROM vexel.trading_accounts a
  WHERE a.id IN (NEW.source_id, NEW.destination_id)
  ORDER BY a.id
  FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM vexel.trading_accounts a JOIN vexel.customers c ON c.id = a.customer_id
    WHERE a.id IN (NEW.source_id, NEW.destination_id)
      AND c.user_id <> NEW.actor_id
  ) THEN
    RAISE EXCEPTION 'Operation accounts must belong to the actor' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER lock_operation_accounts BEFORE INSERT ON vexel.operations
  FOR EACH ROW EXECUTE FUNCTION vexel.lock_operation_accounts();

-- Inspect the final ledger state, after all entries have been written.
CREATE FUNCTION vexel.check_posting_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM vexel.account_balances WHERE account_id=NEW.source_id AND balance >= 0
  ) THEN
    RAISE EXCEPTION 'Posting would overdraw virtual funds' USING ERRCODE = '23514';
  END IF;
  IF (SELECT count(*) FROM vexel.audit_events e
       WHERE e.target_id=NEW.id AND e.target_type='operation'
       AND e.action='financial.' || NEW.kind AND e.actor_id=NEW.actor_id AND e.correlation_id=NEW.correlation_id) <> 1 THEN
    RAISE EXCEPTION 'Posting requires matching audit evidence' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE UNIQUE INDEX operation_posting_audit_unique ON vexel.audit_events (target_id) WHERE target_type='operation' AND action IN ('financial.deposit','financial.withdrawal','financial.transfer');
CREATE CONSTRAINT TRIGGER operation_audit_required AFTER INSERT ON vexel.operations DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION vexel.check_posting_audit();

CREATE TABLE vexel_live.environment (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  database_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  database_name name NOT NULL DEFAULT current_database(),
  environment text NOT NULL DEFAULT 'live' CHECK(environment='live'),
  release_state text NOT NULL DEFAULT 'blocked' CHECK(release_state='blocked')
);
INSERT INTO vexel_live.environment DEFAULT VALUES;
REVOKE ALL ON SCHEMA vexel_live FROM PUBLIC;
REVOKE ALL ON TABLE vexel_live.environment FROM PUBLIC;
CREATE FUNCTION vexel_live.prevent_environment_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Live database identity is immutable';
END;
$$;
CREATE TRIGGER immutable_live_environment BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.environment
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

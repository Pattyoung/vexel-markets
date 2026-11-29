import type { Pool } from "pg";

export async function verifyLiveDatabase(pool:Pool,expected:{database:string;id:string}) {
  if (!expected.database || !expected.id) throw new Error("Live database name and identity are required");
  const {rows:[boundary]}=await pool.query(`SELECT current_database() AS database,
    (to_regnamespace('vexel') IS NULL AND to_regnamespace('vexel_fixture_capability') IS NULL
      AND to_regclass('vexel_live.reconciliation_runs') IS NOT NULL
      AND to_regclass('vexel_live.reference_permissions') IS NOT NULL
      AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('vexel_live.credentials') AND attname='mfa_secret' AND NOT attisdropped)
      AND to_regclass('vexel_live.requote_offers') IS NOT NULL) AS isolated,
    has_database_privilege(current_database(),'CREATE') AS database_create,
    r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls AS privileged
    FROM pg_roles r WHERE r.rolname=current_user`);
  if (!boundary?.isolated || boundary.database!==expected.database || boundary.privileged || boundary.database_create) {
    throw new Error("Live database or runtime role failed isolation verification");
  }
  const {rows:[identity]}=await pool.query(`SELECT database_id,database_name,environment,release_state,
    NOT has_schema_privilege('vexel_live','CREATE') AND
    NOT has_table_privilege('vexel_live.environment','INSERT,UPDATE,DELETE,TRUNCATE') AS read_only
    FROM vexel_live.environment WHERE singleton`);
  if (!identity?.read_only || identity.database_name!==expected.database || identity.database_id!==expected.id ||
    identity.environment!=="live" || identity.release_state!=="blocked") {
    throw new Error("Live database identity or release state is invalid");
  }
  return {environment:"live",releaseState:"blocked"} as const;
}

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";

export async function migrate(pool: Pool, environment:"demo"|"live"="demo", expectedDatabase?:string) {
  const live=environment==="live";
  const schema=live ? "vexel_live" : "vexel";
  const directory = path.resolve(__dirname, live ? "../live-migrations" : "../migrations");
  const files = (await readdir(directory)).filter(file => /^\d+_.+\.sql$/.test(file)).sort();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(74032851)");
    const {rows:[identity]}=await client.query(`SELECT current_database() AS database,
      to_regnamespace('vexel') IS NOT NULL AS demo,to_regnamespace('vexel_live') IS NOT NULL AS live`);
    if (live ? identity.demo || !expectedDatabase || identity.database!==expectedDatabase : identity.live) {
      throw new Error("Database does not match the requested migration environment");
    }
    if (live && !identity.live) {
      const {rows:[existing]}=await client.query(`SELECT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
          AND c.relkind IN ('r','p','v','m','f')) AS present`);
      if (existing.present) throw new Error("Live provisioning requires a dedicated empty database");
    }
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL)`);
    for (const file of files) {
      const sql = await readFile(path.join(directory, file), "utf8");
      const checksum = createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
      const result = await client.query<{ sha256: string }>(`SELECT sha256 FROM ${schema}.schema_migrations WHERE name=$1`, [file]);
      if (result.rows[0]) {
        if (result.rows[0].sha256 !== checksum) throw new Error(`Migration checksum changed: ${file}`);
        continue;
      }
      await client.query(sql);
      await client.query(`INSERT INTO ${schema}.schema_migrations VALUES ($1,$2)`, [file, checksum]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

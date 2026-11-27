import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";

export async function migrate(pool: Pool) {
  const directory = path.resolve(__dirname, "../migrations");
  const files = (await readdir(directory)).filter(file => /^\d+_.+\.sql$/.test(file)).sort();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(74032851)");
    await client.query("CREATE SCHEMA IF NOT EXISTS vexel");
    await client.query("CREATE TABLE IF NOT EXISTS vexel.schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL)");
    for (const file of files) {
      const sql = await readFile(path.join(directory, file), "utf8");
      const checksum = createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
      const result = await client.query<{ sha256: string }>("SELECT sha256 FROM vexel.schema_migrations WHERE name=$1", [file]);
      if (result.rows[0]) {
        if (result.rows[0].sha256 !== checksum) throw new Error(`Migration checksum changed: ${file}`);
        continue;
      }
      await client.query(sql);
      await client.query("INSERT INTO vexel.schema_migrations VALUES ($1,$2)", [file, checksum]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

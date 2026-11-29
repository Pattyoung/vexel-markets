import { Pool } from "pg";
import { migrate } from "../migration-runner";

async function main() {
  const connectionString=process.env.LIVE_MIGRATION_DATABASE_URL;
  const database=process.env.LIVE_DATABASE_NAME;
  if (!connectionString || !database) throw new Error("Live migration credentials and database name are required");
  const pool=new Pool({connectionString,connectionTimeoutMillis:5000});
  try {
    await migrate(pool,"live",database);
    const {rows:[identity]}=await pool.query("SELECT database_id FROM vexel_live.environment WHERE singleton");
    console.log("Live database identity",identity.database_id);
  } finally { await pool.end(); }
}

void main().catch(()=>{
  console.error("Live database provisioning failed");
  process.exitCode=1;
});

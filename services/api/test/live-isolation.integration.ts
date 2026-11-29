import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { verifyLiveDatabase } from "../src/live/identity";
import { migrate } from "../src/migration-runner";

jest.setTimeout(30000);

test("provisions a separate live schema and verifies an independently authenticated read-only role",async()=>{
  const admin=new Pool({connectionString:process.env.DATABASE_URL});
  const suffix=randomUUID().replaceAll("-","");
  const database="live_"+suffix;
  const user="runtime_"+suffix;
  const password=randomBytes(24).toString("hex");
  const url=new URL(process.env.DATABASE_URL!);
  url.pathname="/"+database;
  const migrations=new Pool({connectionString:url.toString()});
  url.username=user;
  url.password=password;
  const runtime=new Pool({connectionString:url.toString()});
  let createdDatabase=false;
  let createdRole=false;
  try {
    await migrate(admin);
    await expect(migrate(admin,"live",new URL(process.env.DATABASE_URL!).pathname.slice(1))).rejects.toThrow("environment");
    await admin.query(`CREATE ROLE ${user} LOGIN PASSWORD '${password}'`);
    createdRole=true;
    await admin.query(`CREATE DATABASE ${database}`);
    createdDatabase=true;
    await migrate(migrations,"live",database);
    await migrate(migrations,"live",database);
    await expect(migrate(migrations)).rejects.toThrow("environment");
    await migrations.query(`REVOKE CONNECT,TEMPORARY ON DATABASE ${database} FROM PUBLIC`);
    await migrations.query(`GRANT CONNECT ON DATABASE ${database} TO ${user}`);
    await migrations.query(`GRANT USAGE ON SCHEMA vexel_live TO ${user}`);
    await migrations.query(`GRANT SELECT ON vexel_live.environment TO ${user}`);
    const {rows:[identity]}=await migrations.query("SELECT database_id FROM vexel_live.environment");
    await expect(verifyLiveDatabase(runtime,{database,id:identity.database_id})).resolves.toEqual({environment:"live",releaseState:"blocked"});
    await expect(verifyLiveDatabase(runtime,{database,id:randomUUID()})).rejects.toThrow("identity");
    await expect(verifyLiveDatabase(migrations,{database,id:identity.database_id})).rejects.toThrow("role");
    await expect(runtime.query("UPDATE vexel_live.environment SET release_state='blocked'")).rejects.toMatchObject({code:"42501"});
    const {rows:[relations]}=await runtime.query("SELECT to_regclass('vexel.users') AS users,to_regclass('vexel.operations') AS cash");
    expect(relations).toEqual({users:null,cash:null});
  } finally {
    await runtime.end();
    await migrations.end();
    try {
      if (createdDatabase) await admin.query(`DROP DATABASE ${database}`);
      if (createdRole) await admin.query(`DROP ROLE ${user}`);
    } finally { await admin.end(); }
  }
});

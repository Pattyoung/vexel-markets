import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { liveOrderPreflight } from "../src/live/admission";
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
    const legacyOwner=randomUUID();
    const directory=path.resolve(__dirname,"../live-migrations");
    const bootstrap=(await readdir(directory)).filter(file=>/^00[1-3]_.*\.sql$/.test(file)).sort();
    await migrations.query(`CREATE SCHEMA vexel_live;
      CREATE TABLE vexel_live.schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL)`);
    for (const file of bootstrap) {
      const sql=await readFile(path.join(directory,file),"utf8");
      await migrations.query(sql);
      await migrations.query("INSERT INTO vexel_live.schema_migrations VALUES($1,$2)",
        [file,createHash("sha256").update(sql.replace(/\r\n/g,"\n")).digest("hex")]);
    }
    await migrations.query(`INSERT INTO vexel_live.identities(id,issuer,subject,role)
      VALUES($1,'test-fixture','existing-isolated-customer','customer')`,[legacyOwner]);
    await migrate(migrations,"live",database);
    await migrate(migrations,"live",database);
    expect((await migrations.query("SELECT id FROM vexel_live.identities WHERE id=$1",[legacyOwner])).rowCount).toBe(1);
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
    await expect(runtime.query("SELECT * FROM vexel_live.current_account_eligibility")).rejects.toMatchObject({code:"42501"});
    const {rows:[relations]}=await runtime.query("SELECT to_regclass('vexel.users') AS users,to_regclass('vexel.operations') AS cash");
    expect(relations).toEqual({users:null,cash:null});
    const customer=randomUUID(), reviewer=randomUUID(), account=randomUUID();
    await migrations.query(`INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES
      ($1,'test-customer-issuer','demo-isolated-fixture','customer'),
      ($2,'test-staff-issuer','demo-isolated-reviewer','compliance_reviewer')`,[customer,reviewer]);
    await migrations.query(`INSERT INTO vexel_live.accounts(id,customer_id,legal_entity,currency)
      VALUES($1,$2,'isolated-test-entity','USD')`,[account,customer]);
    const state=async()=>(await migrations.query(`SELECT decision,eligible FROM vexel_live.current_account_eligibility WHERE account_id=$1`,
      [account])).rows[0];
    const decide=(actor:string,decision:string,validUntil:Date|null)=>migrations.query(`INSERT INTO vexel_live.account_eligibility
      (id,account_id,reviewer_id,decision,evidence_reference,valid_until) VALUES($1,$2,$3,$4,'isolated-test-evidence',$5)`,
    [randomUUID(),account,actor,decision,validUntil]);
    expect(await state()).toEqual({decision:null,eligible:false});
    await expect(decide(customer,"approved",new Date(Date.now()+60000))).rejects.toMatchObject({code:"23503"});
    await expect(decide(reviewer,"approved",new Date(Date.now()-1000))).rejects.toMatchObject({code:"23514"});
    await decide(reviewer,"approved",new Date(Date.now()+60000));
    expect(await state()).toEqual({decision:"approved",eligible:true});
    await decide(reviewer,"suspended",null);
    expect(await state()).toEqual({decision:"suspended",eligible:false});
    await expect(migrations.query("DELETE FROM vexel_live.account_eligibility")).rejects.toThrow("immutable");

    const author=randomUUID(), policyReviewer=randomUUID(), activator=randomUUID(), instrument=randomUUID();
    await migrations.query(`INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES
      ($1,'test-staff-issuer','fixture-author','policy_author'),
      ($2,'test-staff-issuer','fixture-policy-reviewer','policy_reviewer'),
      ($3,'test-staff-issuer','fixture-activator','policy_activator')`,[author,policyReviewer,activator]);
    await migrations.query("INSERT INTO vexel_live.instruments VALUES($1,'FIXTURE','forex')",[instrument]);
    const propose=async(kind:string,terms:object)=>{
      const version=randomUUID();
      await migrations.query(`INSERT INTO vexel_live.trading_versions(id,instrument_id,kind,terms,effective_window,proposed_by)
        VALUES($1,$2,$3,$4,tstzrange(now()-interval '1 minute',now()+interval '1 hour','[)'),$5)`,
      [version,instrument,kind,{environment:"live",...terms},author]);
      return version;
    };
    const review=(version:string,actor:string)=>migrations.query(`INSERT INTO vexel_live.trading_version_reviews
      (version_id,reviewer,evidence_reference) VALUES($1,$2,'isolated-fixture-review')`,[version,actor]);
    const activate=(version:string,actor:string)=>migrations.query(`INSERT INTO vexel_live.trading_version_activations
      (version_id,activated_by) VALUES($1,$2)`,[version,actor]);
    const feed={provider:"isolated-fixture-provider",feed:"fixture",providerSymbol:"FIXTURE"};
    const spec=await propose("specification",feed);
    const denied=await propose("entitlement",{...feed,customerDisplay:true});
    await review(denied,policyReviewer);
    await expect(activate(denied,activator)).rejects.toThrow("pricing rights are incomplete");
    const rights=await propose("entitlement",{...feed,liveStatus:"LIVE_AUTHORIZED",internalUse:true,customerDisplay:true,
      derivedPricing:true,commercialExecution:true,agreementReference:"isolated-fixture-only"});
    const execution=await propose("execution",{model:"instant",exactPrice:true});
    const risk=await propose("risk",{});
    await expect(review(spec,author)).rejects.toMatchObject({code:"23503"});
    await expect(activate(spec,activator)).rejects.toMatchObject({code:"23503"});
    for (const version of [spec,rights,execution,risk]) {
      await review(version,policyReviewer);
      await expect(activate(version,policyReviewer)).rejects.toMatchObject({code:"23503"});
      await activate(version,activator);
    }
    const authority=()=>migrations.query("SELECT * FROM vexel_live.effective_instrument_authority WHERE instrument_id=$1",[instrument]);
    expect((await authority()).rows).toEqual([{instrument_id:instrument,specification_id:spec,entitlement_id:rights,
      execution_policy_id:execution,risk_policy_id:risk}]);
    await decide(reviewer,"approved",new Date(Date.now()+60000));
    const preflight=async(owner:string)=>{
      const client=await migrations.connect();
      try {
        await client.query("BEGIN");
        return await liveOrderPreflight(client,owner,account,instrument);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };
    await expect(preflight(randomUUID())).resolves.toEqual({status:"blocked",reason:"account_unavailable"});
    await expect(preflight(customer)).resolves.toMatchObject({status:"blocked",reason:"live_release_blocked",
      evidence:{specificationId:spec,entitlementId:rights,executionPolicyId:execution,riskPolicyId:risk}});
    const overlap=await propose("execution",{model:"instant",exactPrice:true});
    await review(overlap,policyReviewer);
    await expect(activate(overlap,activator)).rejects.toThrow("overlaps an active policy");
    await migrations.query(`INSERT INTO vexel_live.trading_version_retirements(version_id,retired_by,reason)
      VALUES($1,$2,'fixture withdrawal of rights')`,[rights,activator]);
    expect((await authority()).rows).toEqual([]);
    await expect(preflight(customer)).resolves.toEqual({status:"blocked",reason:"instrument_authority_unavailable"});
  } finally {
    await runtime.end();
    await migrations.end();
    try {
      if (createdDatabase) await admin.query(`DROP DATABASE ${database}`);
      if (createdRole) await admin.query(`DROP ROLE ${user}`);
    } finally { await admin.end(); }
  }
});

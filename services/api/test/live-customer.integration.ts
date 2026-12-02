import { randomBytes,randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Pool } from "pg";
import { URI,type TOTP } from "otpauth";
import { WebSocket } from "ws";
import { migrate } from "../src/migration-runner";
import { CustomerAuth } from "../src/live/customer-auth";
import { LiveCustomerApi } from "../src/live/customer-http";
import { ReferenceMarket } from "../src/live/reference-market";

jest.setTimeout(60000);
test("serves isolated verified customer sessions and rights-gated reference prices",async()=>{
  const admin=new Pool({connectionString:process.env.DATABASE_URL});
  const database="live_customer_"+randomUUID().replaceAll("-","");
  const url=new URL(process.env.DATABASE_URL!);
  url.pathname="/"+database;
  const pool=new Pool({connectionString:url.toString()});
  let code="";
  const auth=new CustomerAuth(pool,async(_email,_purpose,value)=>{code=value;},
    async value=>value==="test-ops-credential" ? {issuer:"fixture",subject:"operations",staffOnly:true} : undefined,randomBytes(32));
  const market=new ReferenceMarket(pool);
  const api=new LiveCustomerApi(pool,auth,market);
  const server=createServer(async(req,res)=>{if (!await api.handle(req,res)) res.writeHead(404).end();});
  const origin="http://localhost:3102";
  api.attach(server,[origin]);
  let created=false;
  try {
    await admin.query(`CREATE DATABASE ${database}`);
    created=true;
    await migrate(pool,"live",database);
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const port=(server.address() as {port:number}).port;
    async function call(path:string,body?:object,token?:string) {
      const response=await fetch("http://127.0.0.1:"+port+"/v1/live/"+path,{method:body ? "POST" : "GET",
        headers:{...(body ? {"Content-Type":"application/json"} : {}),...(token ? {Authorization:"Bearer "+token} : {})},
        body:body ? JSON.stringify(body) : undefined});
      return {status:response.status,body:await response.json()};
    }
    const email="isolated@example.test", password="fixture-password-v1", nextPassword="fixture-password-v2";
    expect((await call("auth/register",{email,password})).status).toBe(202);
    expect((await call("auth/login",{email,password})).status).toBe(401);
    expect((await call("auth/verify",{token:code,password:"attacker-controlled"})).status).toBe(400);
    expect((await call("auth/verify",{token:code,password})).status).toBe(200);
    const original=(await call("auth/login",{email,password})).body;
    const rotated=(await call("auth/refresh",{refreshToken:original.refreshToken})).body;
    expect((await call("profile",undefined,original.accessToken)).status).toBe(401);
    expect((await call("auth/refresh",{refreshToken:original.refreshToken})).status).toBe(401);
    expect((await call("profile",undefined,rotated.accessToken)).status).toBe(401);
    expect((await call("auth/reset",{email})).status).toBe(202);
    expect((await call("auth/reset-confirm",{token:code,password:nextPassword})).status).toBe(200);
    const initial=(await call("auth/login",{email,password:nextPassword})).body.accessToken;
    const setup=(await call("security/mfa/setup",{password:nextPassword},initial)).body;
    const totp=URI.parse(setup.otpUri) as TOTP;
    const timestamp=Date.now();
    const confirmation=await call("security/mfa/confirm",{otp:totp.generate({timestamp:timestamp-30000})},initial);
    expect(confirmation.status).toBe(200);
    const recoveryCode=confirmation.body.recoveryCodes[0];
    expect(confirmation.body.recoveryCodes).toHaveLength(10);
    expect((await call("profile",undefined,initial)).status).toBe(401);
    expect((await call("auth/login",{email,password:nextPassword})).status).toBe(401);
    const otp=totp.generate({timestamp});
    const session=(await call("auth/login",{email,password:nextPassword,otp})).body;
    expect((await call("auth/login",{email,password:nextPassword,otp})).status).toBe(401);
    const profile=(await call("profile",undefined,session.accessToken)).body.profile;
    const account=randomUUID(), foreign=randomUUID(), other=randomUUID();
    await pool.query("INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES($1,'fixture','other','customer')",[other]);
    await pool.query(`INSERT INTO vexel_live.accounts(id,customer_id,legal_entity,currency) VALUES
      ($1,$2,'fixture-entity','USD'),($3,$4,'fixture-entity','USD')`,[account,profile.id,foreign,other]);
    expect((await call("accounts",undefined,session.accessToken)).body.accounts)
      .toMatchObject([{account_id:account,eligible:false,balance:"0",trading:"blocked"}]);
    expect((await call("accounts/"+foreign+"/positions",undefined,session.accessToken)).status).toBe(404);
    const ownSession=(await call("security/sessions",undefined,session.accessToken)).body.sessions;
    expect(ownSession).toEqual([expect.objectContaining({current:true,accessExpires:expect.any(String)})]);
    const foreignSession=randomUUID();
    await pool.query(`INSERT INTO vexel_live.sessions VALUES($1,$2,$3,$4,now()+interval '5 minutes',now()+interval '1 hour',false)`,
      [foreignSession,other,randomBytes(32).toString("hex"),randomBytes(32).toString("hex")]);
    expect((await call("security/sessions/"+foreignSession+"/revoke",{},session.accessToken)).status).toBe(404);
    expect((await pool.query("SELECT revoked FROM vexel_live.sessions WHERE id=$1",[foreignSession])).rows[0].revoked).toBe(false);
    expect((await call("accounts/"+account+"/orders",{},session.accessToken)).body.status).toBe("live_release_blocked");
    expect((await call("operations/market",undefined,session.accessToken)).status).toBe(403);
    const socket=new WebSocket("ws://127.0.0.1:"+port+"/v1/live/stream",{origin});
    await once(socket,"open");
    const received=once(socket,"message");
    socket.send(JSON.stringify({accessToken:session.accessToken}));
    expect(JSON.parse(String((await received)[0]))).toMatchObject({environment:"live",accounts:[{account_id:account}]});
    const closed=once(socket,"close");
    const revocations=await Promise.all([1,2].map(()=>call("security/sessions/"+ownSession[0].id+"/revoke",{},session.accessToken)));
    expect(revocations.filter(result=>result.status===200)).toHaveLength(1);
    expect(revocations.every(result=>[200,401,404].includes(result.status))).toBe(true);
    expect((await closed)[0]).toBe(1008);
    expect((await call("profile",undefined,session.accessToken)).status).toBe(401);
    const continued=(await call("auth/login",{email,password:nextPassword,otp:totp.generate({timestamp:Date.now()+30000})})).body.accessToken;
    expect((await call("profile",undefined,continued)).status).toBe(200);
    expect((await call("auth/recover-mfa",{email,password:"incorrect-password",recoveryCode})).status).toBe(400);
    const replacement=(await call("auth/recover-mfa",{email,password:nextPassword,recoveryCode})).body;
    const replacementTotp=URI.parse(replacement.otpUri) as TOTP;
    const recover={email,password:nextPassword,recoveryCode,otp:replacementTotp.generate({timestamp:Date.now()-30000})};
    const recovered=await Promise.all([call("auth/recover-mfa",recover),call("auth/recover-mfa",recover)]);
    expect(recovered.map(result=>result.status).sort()).toEqual([200,400]);
    expect((await call("profile",undefined,continued)).status).toBe(401);
    const {rows:[storage]}=await pool.query("SELECT recovery_digests FROM vexel_live.credentials WHERE identity_id=$1",[profile.id]);
    expect(storage.recovery_digests).toHaveLength(10);
    expect(storage.recovery_digests).not.toContain(recovered.find(result=>result.status===200)!.body.recoveryCodes[0]);
    expect((await call("auth/recover-mfa",{email,password:nextPassword,recoveryCode})).status).toBe(400);
    const newSession=(await call("auth/login",{email,password:nextPassword,otp:replacementTotp.generate()})).body.accessToken;
    const regenerated=await call("security/mfa/recovery-codes",{
      password:nextPassword,otp:replacementTotp.generate({timestamp:Date.now()+30000}),
    },newSession);
    expect(regenerated.body.recoveryCodes).toHaveLength(10);
    expect(regenerated.body.recoveryCodes).not.toContain(recovered.find(result=>result.status===200)!.body.recoveryCodes[0]);

    const [author,reviewer,activator,instrument,version,permission]=Array.from({length:6},randomUUID);
    await pool.query(`INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES
      ($1,'fixture','author','policy_author'),($2,'fixture','reviewer','policy_reviewer'),($3,'fixture','activator','policy_activator')`,
    [author,reviewer,activator]);
    await pool.query("INSERT INTO vexel_live.instruments VALUES($1,'FIXTURE','crypto')",[instrument]);
    await pool.query(`INSERT INTO vexel_live.trading_versions(id,instrument_id,kind,terms,effective_window,proposed_by)
      VALUES($1,$2,'specification',$3,tstzrange(now()-interval '1 hour',now()+interval '1 hour','[)'),$4)`,
    [version,instrument,{environment:"live",provider:"test-fixture-provider",feed:"fixture",
      pricing:{tick:"0.01",spreadTicks:2,maxSpreadTicks:5,maxAgeMs:10000,futureSkewMs:0,maxMoveBps:100,recoveryTicks:2}},author]);
    await pool.query("INSERT INTO vexel_live.trading_version_reviews(version_id,reviewer,evidence_reference) VALUES($1,$2,'fixture')",[version,reviewer]);
    await pool.query("INSERT INTO vexel_live.trading_version_activations(version_id,activated_by) VALUES($1,$2)",[version,activator]);
    await pool.query(`INSERT INTO vexel_live.reference_permissions(id,instrument_id,provider,feed,symbol,evidence_reference,
      internal_use,customer_display,derived_pricing,derived_display,effective_window,reviewed_by,activated_by)
      VALUES($1,$2,'test-fixture-provider','fixture','X/Y','test-only',true,true,true,true,
      tstzrange(now()-interval '1 hour',now()+interval '1 hour','[)'),$3,$4)`,[permission,instrument,reviewer,activator]);
    const epoch=randomUUID();
    function delivery(sequence:string) {
      const now=Date.now();
      return {provider:"test-fixture-provider",dataset:"fixture",symbol:"X/Y",epoch,sourceSequence:sequence,
        sourceAt:new Date(now).toISOString(),receivedAt:now,replayAt:now,raw:{fixture:true},bid:"100",ask:"100.02"};
    }
    await market.ingest({...delivery("1"),symbol:"WRONG"});
    const first=delivery("1");
    await market.ingest(first);
    await market.ingest(first);
    await market.ingest(delivery("2"));
    expect((await market.catalog())[0]).toMatchObject({executable:false,reference:{bid:"100",ask:"100.02"},indicative:{bid:"100",ask:"100.02"}});
    expect((await pool.query("SELECT count(*)::int AS count FROM vexel_live.provider_observations")).rows[0].count).toBe(2);
    expect(await market.history(instrument,"1m")).toMatchObject({classification:"unavailable",bars:[]});
    const {rows:[historyGrant]}=await pool.query(`INSERT INTO vexel_live.reference_history_grants
      (permission_id,evidence_reference,effective_window,storage_allowed,customer_display,reviewed_by,activated_by)
      VALUES($1,'isolated history fixture',tstzrange(now()-interval '1 minute',now()+interval '1 hour','[)'),true,true,$2,$3)
      RETURNING id,recorded_at`,[permission,reviewer,activator]);
    await market.guard("test-fixture-provider","feed_disconnected");
    expect((await market.catalog())[0].reference).toBeNull();
    // PostgreSQL stores microseconds but the fixture's receivedAt is whole milliseconds.
    // Advance past the grant's recorded millisecond so these observations are received after approval.
    while (Date.now()<=historyGrant.recorded_at.getTime()) await new Promise(resolve=>setTimeout(resolve,1));
    await market.ingest(delivery("3"));
    await market.ingest(delivery("4"));
    expect((await market.catalog())[0].reference).not.toBeNull();
    expect(await market.history(instrument,"1m")).toMatchObject({
      classification:"historical_reference",historyGrantId:historyGrant.id,unobservedIntervals:0,
      bars:[expect.objectContaining({open:"100",high:"100",low:"100",close:"100"})],
    });
    await pool.query("INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES($1,'fixture','operations','operations')",[randomUUID()]);
    const control="operations/reference/"+permission+"/";
    expect((await call(control+"suspend",{reason:"test recovery"},"test-ops-credential")).status).toBe(200);
    expect((await market.catalog())[0].reference).toBeNull();
    expect(await market.history(instrument,"1m")).toMatchObject({classification:"unavailable",bars:[]});
    expect((await call(control+"resume",{reason:"no new book"},"test-ops-credential")).status).toBe(409);
    await new Promise(resolve=>setTimeout(resolve,25));
    await market.ingest(delivery("5"));
    await market.ingest(delivery("6"));
    expect((await market.catalog())[0].reference).toBeNull();
    expect((await call(control+"resume",{reason:"validated recovery"},"test-ops-credential")).status).toBe(200);
    expect((await market.catalog())[0].reference).not.toBeNull();
    await pool.query("INSERT INTO vexel_live.reference_history_withdrawals(grant_id,actor,reason) VALUES($1,$2,'fixture withdrawal')",
      [historyGrant.id,activator]);
    expect(await market.history(instrument,"1m")).toMatchObject({classification:"unavailable",bars:[]});
    expect((await pool.query("SELECT 1 FROM vexel_live.reference_history_samples WHERE history_grant_id=$1",[historyGrant.id])).rowCount)
      .toBeGreaterThan(0);
    await pool.query("INSERT INTO vexel_live.reference_retirements(permission_id,actor,reason) VALUES($1,$2,'fixture revoke')",[permission,activator]);
    await market.ingest(delivery("7"));
    expect((await market.catalog())[0]).toMatchObject({reference:null,indicative:null,executable:false});
    expect((await market.mappings("test-fixture-provider","fixture"))).toEqual([]);
    expect((await pool.query("SELECT to_regnamespace('vexel') AS demo")).rows[0].demo).toBeNull();
  } finally {
    api.close();
    if (server.listening) await new Promise<void>(resolve=>server.close(()=>resolve()));
    await pool.end();
    try { if (created) await admin.query(`DROP DATABASE ${database}`); } finally { await admin.end(); }
  }
});

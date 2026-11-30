import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";
import { reconcileLiveAccount } from "../src/live/reconcile";

jest.setTimeout(90000);

test("enforces an approved account margin overlay across forex, metals and pending exposure",async()=>{
  const f=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,true,undefined,
    {reserve:true,accountPortfolio:true});
  try {
    let access="";
    async function call(path:string,body?:object,status=200,token=access) {
      const response=await fetch("http://127.0.0.1:"+f.port+"/v1/live/"+path,{
        method:body ? "POST" : "GET",headers:{Authorization:"Bearer "+token,
          ...(body ? {"Content-Type":"application/json","Idempotency-Key":randomUUID()} : {})},
        body:body ? JSON.stringify(body) : undefined,
      });
      const result=await response.json();
      expect({status:response.status,error:response.status!==status ? result : undefined}).toEqual({status,error:undefined});
      return result;
    }
    const email="account-overlay@example.test",password="staging-fixture-password",secondary=f.secondary!;
    await call("auth/register",{email,password},202);
    await call("auth/verify",{token:f.challenge(),password});
    access=(await call("auth/login",{email,password})).accessToken;
    await f.fund(email);
    const reason="Isolated account overlay approval",policy="operations/staging-policy/";
    const {rows:[reference]}=await f.owner.query(`INSERT INTO vexel_live.reference_permissions
      (id,instrument_id,provider,feed,symbol,evidence_reference,internal_use,effective_window,reviewed_by,activated_by)
      SELECT gen_random_uuid(),$1,'staging-fixture','test-only','STAGE-CFD','fixture mapping',true,
        tstzrange(now()-interval '1 minute',now()+interval '2 hours','[)'),r.id,a.id
      FROM vexel_live.identities r CROSS JOIN vexel_live.identities a
      WHERE r.role='policy_reviewer' AND a.role='policy_activator' RETURNING id`,[f.instrument]);
    const effectiveFrom=new Date(Date.now()-5000).toISOString(),effectiveTo=new Date(Date.now()+3600000).toISOString();
    const history=await call(policy+"propose",{kind:"history_rights",instrumentId:f.instrument,
      reason,effectiveFrom,effectiveTo,terms:{permissionId:reference.id,evidenceReference:"Isolated fixture rights",
        storageAllowed:true,customerDisplay:true}},200,f.authorToken);
    const historyDecision={versionId:history.versionId,reason};
    await call(policy+"review",historyDecision,200,f.reviewerToken);
    await call(policy+"activate",historyDecision,409,f.activatorToken);
    await call(policy+"finance",historyDecision,200,f.financeToken);
    await call(policy+"activate",historyDecision,200,f.activatorToken);
    expect((await f.owner.query("SELECT 1 FROM vexel_live.reference_history_grants WHERE policy_version_id=$1",[history.versionId])).rowCount).toBe(1);
    await call(policy+"retire",historyDecision,200,f.activatorToken);
    expect((await f.owner.query(`SELECT 1 FROM vexel_live.reference_history_withdrawals w
      JOIN vexel_live.reference_history_grants g ON g.id=w.grant_id WHERE g.policy_version_id=$1`,[history.versionId])).rowCount).toBe(1);
    const proposed=await call(policy+"propose",{kind:"account_risk",instrumentId:f.instrument,accountId:f.account,reason,
      effectiveFrom,effectiveTo,
      terms:{model:"account_notional_v1",maxGross:"320",maxNet:"320",maxInstrumentShare:"1",maxAssetClassShare:"1",
        bands:[{upTo:"150",initialRate:"0.5",maintenanceRate:"0.25"},{upTo:null,initialRate:"1",maintenanceRate:"0.5"}]}},200,f.authorToken);
    const approval={versionId:proposed.versionId,reason};
    await call(policy+"review",approval,200,f.reviewerToken);
    await call(policy+"finance",approval,200,f.financeToken);
    await call(policy+"activate",approval,200,f.activatorToken);
    const account="accounts/"+f.account;
    const first=await f.quote("100","100.02");
    const second=await secondary.quote("200","200.02");
    const primary={type:"market",instrument:f.instrument,quote:first,lots:"1",side:"buy",price:"100.02"};
    expect(await call(account+"/orders",primary)).toMatchObject({status:"filled"});
    const held=await call(account+"/instructions",{action:"place",kind:"limit",side:"buy",lots:"1",instrument:secondary.instrument,limit:"198"});
    expect(held).toMatchObject({status:"working"});
    expect((await call(account+"/valuation")).valuation).toMatchObject({reconciled:true,usedMargin:"100",pendingMargin:"100",
      availableMargin:"770.98",accountPortfolio:{gross:"300.02",net:"300.02",openMargin:{initial:"50",maintenance:"25"},
        totalMargin:{initial:"225.02",maintenance:"112.51"}}});
    const blocked=await Promise.all([call(account+"/orders",{...primary,lots:"0.3"}),
      call(account+"/orders",{...primary,lots:"0.4"})]);
    for (const result of blocked) expect(result).toMatchObject({status:"rejected",reason:"account_portfolio_limit"});
    expect(await call(account+"/instructions",{action:"cancel",id:held.id,revision:"1"})).toMatchObject({status:"cancelled"});
    expect(await call(account+"/orders",{...primary,instrument:secondary.instrument,quote:second,price:"200.02"}))
      .toMatchObject({status:"filled"});
    expect((await call(account+"/valuation")).valuation).toMatchObject({reconciled:true,usedMargin:"225",pendingMargin:"0",
      maintenanceMargin:"112.5",accountPortfolio:{gross:"300",status:"current"}});
    const db=await f.owner.connect();
    try {
      await db.query("BEGIN");
      await db.query("ALTER TABLE vexel_live.orders DISABLE TRIGGER immutable_history");
      await db.query(`UPDATE vexel_live.orders SET request=jsonb_set(request,'{portfolioDecision,gross}','"1"')
        WHERE account_id=$1 AND request ? 'portfolioDecision'`,[f.account]);
      expect(await reconcileLiveAccount(db,f.account)).toMatchObject({reconciled:false,
        exceptions:expect.arrayContaining([expect.objectContaining({kind:"portfolio_risk_evidence_mismatch"})])});
    } finally {await db.query("ROLLBACK");db.release();}
    await call(policy+"retire",approval,200,f.activatorToken);
    expect(await call(account+"/orders",{...primary,lots:"0.1"})).toMatchObject({status:"rejected",reason:"account_portfolio_unavailable"});
  } finally {await f.close();}
});

import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";

jest.setTimeout(90000);
test("opens only governed owned staging accounts and serializes the account limit",async()=>{
  const f=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,false,undefined,{accountLeverage:10});
  try {
    const base="http://127.0.0.1:"+f.port+"/v1/live/";
    async function call(path:string,body?:object,token?:string){
      const response=await fetch(base+path,{method:body?"POST":"GET",headers:{
        ...(token?{Authorization:"Bearer "+token}:{}),...(body?{"Content-Type":"application/json"}:{}),
      },body:body?JSON.stringify(body):undefined});
      return {status:response.status,body:await response.json()};
    }
    async function register(email:string){
      const password="staging-account-fixture";
      expect((await call("auth/register",{email,password})).status).toBe(202);
      expect((await call("auth/verify",{token:f.challenge(),password})).status).toBe(200);
      const token=(await call("auth/login",{email,password})).body.accessToken;
      return {token,id:(await call("profile",undefined,token)).body.profile.id};
    }
    const customer=await register("account-product@example.test"),other=await register("other-product@example.test");
    const policies="operations/staging-policy/";
    const proposal=await call(policies+"propose",{kind:"account_product",instrumentId:f.instrument,
      effectiveFrom:new Date(Date.now()-1000).toISOString(),effectiveTo:new Date(Date.now()+600000).toISOString(),
      reason:"Isolated account product test",terms:{accountType:"fixture",legalEntity:"staging-fixture",currencies:["USD"],
        leverages:[10,20],minimumLeverage:10,maximumLeverage:20,maximumAccounts:1,customerIds:[customer.id]}},f.authorToken);
    expect(proposal.body).toMatchObject({status:"recorded"});
    const policy=proposal.body.versionId,decision={versionId:policy,reason:"Fixture staff review"};
    expect((await call(policies+"review",decision,f.authorToken)).status).toBe(403);
    for (const [action,token] of [["review",f.reviewerToken],["finance",f.financeToken],["activate",f.activatorToken]])
      expect((await call(policies+action,decision,token)).body).toMatchObject({status:"recorded"});
    expect((await call("account-products",undefined,customer.token)).body.rows).toEqual([expect.objectContaining({id:policy,leverages:[10]})]);
    expect((await call("account-products",undefined,other.token)).body.rows).toEqual([]);
    const input={policy,currency:"USD",leverage:"10",key:randomUUID()};
    expect((await call("accounts",input,other.token)).body.status).toBe("configuration_unavailable");
    expect((await call("accounts",{...input,leverage:"20"},customer.token)).body.status).toBe("leverage_restricted");
    const inputs=[input,{...input,key:randomUUID()}];
    const results=await Promise.all(inputs.map(body=>call("accounts",body,customer.token)));
    expect(results.map(result=>result.body.status).sort()).toEqual(["account_limit_reached","created"]);
    const winner=results.findIndex(result=>result.body.status==="created");
    const account=results[winner].body.accountId;
    expect((await call("accounts",inputs[winner],customer.token)).body.accountId).toBe(account);
    expect((await call("accounts",undefined,customer.token)).body.accounts).toEqual([
      expect.objectContaining({account_id:account,eligible:false,productPolicyId:policy,leverage:10,balance:"0"}),
    ]);
    const review="operations/staging-accounts/"+account+"/review";
    const reviewTerms={decision:"approved",evidence:"Independent staging fixture review",validUntil:new Date(Date.now()+120000).toISOString()};
    expect((await call(review,reviewTerms,f.operationsToken)).status).toBe(403);
    expect((await call(review,reviewTerms,f.complianceToken)).body.status).toBe("recorded");
    expect((await call("accounts",undefined,customer.token)).body.accounts[0].eligible).toBe(true);
    expect((await call("accounts/"+account+"/deactivate",{},other.token)).status).toBe(404);
    expect((await call("accounts/"+account+"/deactivate",{},customer.token)).body.status).toBe("closed");
    expect((await call("accounts",undefined,customer.token)).body.accounts[0]).toMatchObject({eligible:false,decision:"closed"});
    expect((await f.owner.query("SELECT count(*)::int AS count FROM vexel_live.audit_outbox WHERE kind LIKE 'staging.account.%'")).rows[0].count).toBe(3);
  } finally {await f.close();}
});

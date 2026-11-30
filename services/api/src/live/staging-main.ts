import { Pool } from "pg";
import { CustomerAuth } from "./customer-auth";
import { mailRelay } from "./mail-relay";
import { staffOidc } from "./staff-oidc";
import { stagingTerminal } from "./staging-http";

async function main(){
  const {STAGING_DATABASE_URL:connectionString,STAGING_DATABASE_NAME:database,STAGING_DATABASE_ID:id}=process.env;
  if (process.env.TRADING_MODE!=="staging" || !connectionString || !database || !id) throw new Error("Staging configuration required");
  const pool=new Pool({connectionString,max:6,connectionTimeoutMillis:5000,statement_timeout:5000});
  pool.on("error",()=>console.error("Staging database connection lost"));
  try {
    const key=process.env.STAGING_MFA_KEY_HEX;
    if (key && !/^[a-f0-9]{64}$/i.test(key)) throw new Error("Invalid staging MFA key");
    const deliver=mailRelay(process.env.STAGING_MAIL_RELAY_URL,process.env.STAGING_MAIL_RELAY_TOKEN);
    const {STAGING_STAFF_ISSUER:issuer,STAGING_STAFF_AUDIENCE:audience,STAGING_STAFF_JWKS_URL:jwksUrl,STAGING_STAFF_MFA_ACR:mfaAcr}=process.env;
    if ([issuer,audience,jwksUrl,mfaAcr].some(Boolean) && ![issuer,audience,jwksUrl,mfaAcr].every(Boolean)) {
      throw new Error("Complete staging staff OIDC configuration required");
    }
    const staff=issuer && audience && jwksUrl && mfaAcr ? staffOidc({issuer,audience,jwksUrl,mfaAcr}) : undefined;
    const api=await stagingTerminal(pool,new CustomerAuth(pool,deliver,staff,key ? Buffer.from(key,"hex") : undefined),{database,id},
      (process.env.STAGING_CUSTOMER_ORIGINS ?? "").split(",").map(origin=>origin.trim()).filter(Boolean));
    const close=()=>void api.close().finally(()=>pool.end());
    process.once("SIGINT",close);
    process.once("SIGTERM",close);
    api.server.on("error",()=>{process.exitCode=1;close();});
    api.server.listen(Number(process.env.STAGING_PORT ?? "3202"),"127.0.0.1");
  } catch(error) { await pool.end();throw error; }
}
void main().catch(()=>{console.error("Staging terminal failed identity verification");process.exitCode=1;});

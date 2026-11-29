import { createServer } from "node:http";
import { Pool } from "pg";
import { verifyLiveDatabase } from "./identity";
import { CustomerAuth, type DeliverChallenge } from "./customer-auth";
import { LiveCustomerApi } from "./customer-http";
import { ReferenceMarket } from "./reference-market";
import { startReferenceRuntime } from "./reference-runtime";

async function main() {
  const connectionString=process.env.LIVE_DATABASE_URL;
  const database=process.env.LIVE_DATABASE_NAME;
  const id=process.env.LIVE_DATABASE_ID;
  if (!connectionString || !database || !id || process.env.TRADING_MODE!=="live") {
    throw new Error("Independent live service configuration is required");
  }
  const pool=new Pool({connectionString,connectionTimeoutMillis:5000,statement_timeout:5000,max:4});
  pool.on("error",()=>console.error("Live PostgreSQL idle connection unavailable"));
  const verify=()=>verifyLiveDatabase(pool,{database,id});
  try { await verify(); } catch (error) { await pool.end(); throw error; }
  const mailUrl=process.env.LIVE_MAIL_RELAY_URL;
  const mailToken=process.env.LIVE_MAIL_RELAY_TOKEN;
  let deliver:DeliverChallenge|undefined;
  if (mailUrl || mailToken) {
    if (!mailUrl || !mailToken || new URL(mailUrl).protocol!=="https:") throw new Error("Live mail relay requires an HTTPS endpoint and scoped token");
    deliver=async(email,purpose,token)=>{
      const result=await fetch(mailUrl,{method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),
        headers:{"Content-Type":"application/json",Authorization:"Bearer "+mailToken},
        body:JSON.stringify({email,purpose,token})});
      if (!result.ok) throw new Error("Challenge delivery unavailable");
    };
  }
  const market=new ReferenceMarket(pool);
  const key=process.env.LIVE_MFA_KEY_HEX;
  if (key && !/^[0-9a-f]{64}$/i.test(key)) throw new Error("Live MFA key must be a 32-byte secret");
  const api=new LiveCustomerApi(pool,new CustomerAuth(pool,deliver,undefined,key ? Buffer.from(key,"hex") : undefined),market);
  let stopFeed:(()=>Promise<void>)|undefined;
  if (process.env.LIVE_KRAKEN_REFERENCE==="enabled") {
    if (!process.env.LIVE_FEED_DATABASE_URL) throw new Error("Independent feed database credentials are required");
    const feedPool=new Pool({connectionString:process.env.LIVE_FEED_DATABASE_URL,connectionTimeoutMillis:5000,statement_timeout:5000,max:2});
    feedPool.on("error",()=>console.error("Live feed idle connection unavailable"));
    try { await verifyLiveDatabase(feedPool,{database,id}); } catch (error) { await feedPool.end();await pool.end();throw error; }
    const stop=startReferenceRuntime(new ReferenceMarket(feedPool));
    stopFeed=async()=>{try { await stop(); } finally { await feedPool.end(); }};
  }
  const server=createServer(async (request,response)=>{
    if (await api.handle(request,response)) return;
    if (request.method!=="GET" || !["/health","/readiness"].includes(request.url ?? "")) {
      response.writeHead(404).end();
      return;
    }
    response.setHeader("Content-Type","application/json");
    response.setHeader("Cache-Control","no-store");
    try {
      const status=await verify();
      if (request.url==="/readiness") response.statusCode=503;
      response.end(JSON.stringify(status));
    }
    catch { response.writeHead(503).end(JSON.stringify({status:"database_unavailable"})); }
  });
  api.attach(server,(process.env.LIVE_CUSTOMER_ORIGINS ?? "").split(",").map(value=>value.trim()).filter(Boolean));
  server.requestTimeout=10000;
  const shutdown=()=>{
    api.close();
    server.close(()=>{void Promise.resolve(stopFeed?.()).catch(()=>{}).finally(()=>pool.end());});
  };
  process.once("SIGTERM",shutdown);
  process.once("SIGINT",shutdown);
  server.on("error",()=>{
    console.error("Live health listener failed");
    void pool.end();
    process.exitCode=1;
  });
  server.listen(Number(process.env.LIVE_HEALTH_PORT ?? "3201"),"0.0.0.0");
}

void main().catch(()=>{
  console.error("Live runtime failed environment verification");
  process.exitCode=1;
});

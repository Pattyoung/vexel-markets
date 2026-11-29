import { createServer } from "node:http";
import { Pool } from "pg";
import { verifyLiveDatabase } from "./identity";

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
  const server=createServer(async (request,response)=>{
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
  server.requestTimeout=10000;
  const shutdown=()=>server.close(()=>{void pool.end();});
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

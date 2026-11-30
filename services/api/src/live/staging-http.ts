import { createServer } from "node:http";
import type { Pool,PoolClient } from "pg";
import { CustomerAuth } from "./customer-auth";
import { LiveCustomerApi } from "./customer-http";
import { ReferenceMarket } from "./reference-market";
import { StagingOrders } from "./staging-orders";

export async function stagingTerminal(pool:Pool,auth:CustomerAuth,identity:{database:string;id:string},origins:string[]) {
  const staging=await StagingOrders.open(pool,auth,identity);
  const api=new LiveCustomerApi(pool,auth,new ReferenceMarket(pool),staging);
  const server=createServer(async(request,response)=>{
    if (await api.handle(request,response)) return;
    if (request.method==="GET" && ["/health","/readiness"].includes(request.url ?? "")) {
      try {
        const {rows:[row]}=await pool.query("SELECT vexel_live.fixture_evidence_allowed() AS ready");
        response.writeHead(row?.ready ? 200 : 503,{"Content-Type":"application/json","Cache-Control":"no-store"});
        response.end(JSON.stringify({environment:"staging_test",commercialRelease:"blocked",fixtureReady:Boolean(row?.ready)}));
      } catch {
        response.writeHead(503,{"Content-Type":"application/json","Cache-Control":"no-store"});
        response.end(JSON.stringify({environment:"staging_test",commercialRelease:"blocked",fixtureReady:false}));
      }
      return;
    }
    response.writeHead(404).end();
  });
  server.requestTimeout=10000;
  api.attach(server,origins);
  let listener:PoolClient|undefined, pending:Promise<void>|undefined, processing:Promise<void>|undefined, stopped=false;
  let wake=false;
  const processInstructions=()=>{
    if (stopped) return;
    wake=true;
    if (!processing) processing=(async()=>{
      while (wake && !stopped) {
        wake=false;
        await staging.instructions.work();
        await staging.financing.work();
        await staging.monitorRisk();
      }
    })().catch(()=>console.error("Staging instruction processing interrupted"))
      .finally(()=>{processing=undefined;});
  };
  const listen=async()=>{
    let connection:PoolClient|undefined;
    try {
      connection=await pool.connect();
      connection.on("notification",()=>{api.notify();processInstructions();});
      await connection.query("LISTEN vexel_terminal");
      if (stopped) {connection.release(true);return;}
      listener=connection;
      processInstructions();
      const active=connection;
      active.once("error",()=>{listener=undefined;active.release(true);});
    } catch {
      connection?.release(true);
    }
  };
  const timer=setInterval(()=>{
    if (!listener && !pending) pending=listen().finally(()=>{pending=undefined;});
    processInstructions();
  },3000);
  pending=listen().finally(()=>{pending=undefined;});
  return {server,async close(){
    stopped=true;
    clearInterval(timer);
    await pending;
    await processing;
    listener?.release(true);
    api.close();
    if (server.listening) await new Promise<void>(resolve=>server.close(()=>resolve()));
  }};
}

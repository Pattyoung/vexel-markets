import { randomUUID } from "node:crypto";
import type { IncomingMessage,Server,ServerResponse } from "node:http";
import type { Pool } from "pg";
import { WebSocket,WebSocketServer } from "ws";
import { CustomerAuth } from "./customer-auth";
import { policyReaders,staffPolicyRoles,StagingPolicy } from "./staging-policy";
import { ReferenceMarket } from "./reference-market";
import type { StagingOrders } from "./staging-orders";
import { StagingAccounts } from "./staging-accounts";

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type Body=Record<string,unknown>;
const field=(body:Body,key:string)=>typeof body[key]==="string" ? body[key] as string : "";
function reply(response:ServerResponse,status:number,value:unknown){
  response.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
  response.end(JSON.stringify(value));
}

async function read(request:IncomingMessage):Promise<Body>{
  const payload:Buffer[]=[];
  let bytes=0;
  for await (const chunk of request) {
    const buffer=Buffer.from(chunk);
    bytes+=buffer.length;
    if (bytes>8192) throw new Error("Invalid request body");
    payload.push(buffer);
  }
  const value=JSON.parse(Buffer.concat(payload).toString("utf8"));
  if (!value || typeof value!=="object" || Array.isArray(value)) throw new Error("Invalid request body");
  return value;
}

export class LiveCustomerApi {
  private readonly sockets=new WebSocketServer({noServer:true,maxPayload:2048});
  private readonly refresh=new Set<()=>void>();
  constructor(private readonly pool:Pool,private readonly auth:CustomerAuth,private readonly market:ReferenceMarket,
    private readonly staging?:StagingOrders){}

  private get environment(){return this.staging ? "staging_test" : "live";}

  private async instruments(){
    if (!this.staging) return this.market.catalog();
    const [catalog,quotes]=await Promise.all([this.staging.catalog(),this.staging.executableQuotes()]);
    const byInstrument=new Map(quotes.map(quote=>[quote.instrumentId,quote]));
    return catalog.map(instrument=>({...instrument,executable:byInstrument.has(instrument.id),testQuote:byInstrument.get(instrument.id) ?? null}));
  }

  notify(){ for (const publish of this.refresh) publish(); }

  async handle(request:IncomingMessage,response:ServerResponse) {
    const path=(request.url ?? "").split("?")[0];
    if (!path.startsWith("/v1/live/")) return false;
    const correlation=randomUUID();
    response.setHeader("X-Correlation-Id",correlation);
    const access=request.headers.authorization?.match(/^Bearer (\S+)$/)?.[1] ?? "";
    try {
      if (path.startsWith("/v1/live/auth/") && request.method==="POST") {
        if (!await this.auth.allow("auth-ip:"+(request.socket.remoteAddress ?? "unavailable"),100)) {
          reply(response,429,{status:"rate_limited"});return true;
        }
        let body:Body;
        try { body=await read(request); } catch { reply(response,400,{status:"invalid_body"});return true; }
        const email=field(body,"email"), password=field(body,"password");
        const action=path.split("/").at(-1);
        if (action==="recover-mfa") {
          const recovery=await this.auth.recoverMfa(email,password,field(body,"recoveryCode"),field(body,"otp"),correlation);
          reply(response,recovery?200:400,recovery ?? {status:"recovery_denied"});return true;
        }
        if (action==="login" || action==="refresh") {
          const session=action==="login" ? await this.auth.login(email,password,correlation,field(body,"otp")) :
            await this.auth.rotate(field(body,"refreshToken"),correlation);
          reply(response,session ? 200 : 401,session ?? {status:"authentication_failed"});return true;
        }
        if (action==="logout") {
          await this.auth.logout(access,correlation);reply(response,200,{status:"logged_out"});return true;
        }
        if (action==="verify" || action==="reset-confirm") {
          const ok=await this.auth.confirm(field(body,"token"),action==="verify" ? "verify" : "reset",password,correlation);
          reply(response,ok ? 200 : 400,{status:ok ? "confirmed" : "invalid_challenge"});return true;
        }
        if (action==="register" || action==="reset") {
          const status=action==="register" ? await this.auth.register(email,password,correlation) : await this.auth.reset(email,correlation);
          reply(response,status==="accepted" ? 202 : status==="rate_limited" ? 429 : status==="delivery_unavailable" ? 503 : 400,{status});return true;
        }
        reply(response,404,{status:"not_found"});return true;
      }
      const actor=await this.auth.principal(access);
      if (!actor) { reply(response,401,{status:"authentication_required"});return true; }
      if (this.staging && path==="/v1/live/operations/staging-jurisdiction" && request.method==="POST") {
        if (actor.role!=="compliance_reviewer") {reply(response,403,{status:"forbidden"});return true;}
        let body:Body;
        try {body=await read(request);} catch {reply(response,400,{status:"invalid_body"});return true;}
        const outcome=await new StagingAccounts(this.pool).classify(actor.id,field(body,"customer"),correlation,
          field(body,"jurisdiction"),field(body,"evidence"),field(body,"validUntil"));
        reply(response,outcome.status==="recorded"?200:outcome.status==="not_found"?404:400,outcome);return true;
      }
      if (this.staging && path==="/v1/live/operations/staging-accounts" && request.method==="GET") {
        if (!policyReaders.has(actor.role) && actor.role!=="compliance_reviewer") {
          reply(response,403,{status:"forbidden"});return true;
        }
        await this.auth.accessEvent(actor,"staging_accounts_inspected",correlation);
        const {rows}=await this.pool.query(`SELECT a.account_id,a.customer_id,a.legal_entity,a.currency,
          a.eligible,a.decision,a.valid_until,c.policy_id,c.account_type,
          vexel_live.current_product_leverage(a.account_id,clock_timestamp()) AS leverage,
          vexel_live.staging_initial_deposit(a.account_id) AS "initialDeposit",
          vexel_live.staging_maintenance_balance(a.account_id) AS "maintenanceBalance"
          FROM vexel_live.current_account_eligibility a JOIN vexel_live.staging_account_configurations c USING(account_id)
          ORDER BY a.account_id LIMIT 100`);
        reply(response,200,{environment:this.environment,role:actor.role,rows});return true;
      }
      if (this.staging && path==="/v1/live/operations/staging-mfa-events" && request.method==="GET") {
        if (!["operations","compliance_reviewer"].includes(actor.role)) {reply(response,403,{status:"forbidden"});return true;}
        const {rows}=await this.pool.query(`SELECT identity_id,event,correlation_id,recorded_at AS occurred_at
          FROM vexel_live.security_events WHERE event LIKE 'mfa_%' ORDER BY id DESC LIMIT 100`);
        await this.auth.accessEvent(actor,"staging_mfa_events_inspected",correlation);
        reply(response,200,{environment:this.environment,rows});return true;
      }
      const accountReview=path.match(/^\/v1\/live\/operations\/staging-accounts\/([^/]+)\/review$/);
      if (this.staging && path==="/v1/live/operations/staging-leverage" && request.method==="GET") {
        if (!["finance","operations"].includes(actor.role)) {reply(response,403,{status:"forbidden"});return true;}
        await this.auth.accessEvent(actor,"staging_leverage_inspected",correlation);
        reply(response,200,{rows:await new StagingAccounts(this.pool).leverageRequests()});return true;
      }
      const leverageRoute=path.match(/^\/v1\/live\/(operations\/staging-accounts|accounts)\/([^/]+)\/leverage$/);
      if (this.staging && leverageRoute && uuid.test(leverageRoute[2])) {
        const role=leverageRoute[1]==="accounts" ? "customer" : "finance";
        if (actor.role!==role) {reply(response,403,{status:"forbidden"});return true;}
        const service=new StagingAccounts(this.pool);
        const account=leverageRoute[2];
        if (request.method==="GET" && role==="customer") {
          reply(response,200,{rows:await service.leverageRequests(actor.id,account)});return true;
        }
        if (request.method==="POST") {
          let body:Body;
          try {body=await read(request);} catch {reply(response,400,{status:"invalid_body"});return true;}
          const result=await service.leverageChange(actor.id,role,account,correlation,{
            action:field(body,"action"),id:field(body,"id"),key:field(body,"key"),leverage:field(body,"leverage"),reason:field(body,"reason"),
          });
          reply(response,["requested","approved","rejected","cancelled"].includes(result.status)?200:result.status==="not_found"?404:409,result);
          return true;
        }
      }
      if (this.staging && accountReview && uuid.test(accountReview[1]) && request.method==="POST") {
        if (actor.role!=="compliance_reviewer") {reply(response,403,{status:"forbidden"});return true;}
        let body:Body;
        try {body=await read(request);} catch {reply(response,400,{status:"invalid_body"});return true;}
        const outcome=await new StagingAccounts(this.pool).review(actor.id,accountReview[1],correlation,
          field(body,"decision"),field(body,"evidence"),field(body,"validUntil"));
        reply(response,outcome.status==="recorded"?200:outcome.status==="not_found"?404:409,outcome);return true;
      }
      if (this.staging && path==="/v1/live/operations/staging-policy" && request.method==="GET") {
        if (!policyReaders.has(actor.role)) {reply(response,403,{status:"forbidden"});return true;}
        await this.auth.accessEvent(actor,"staging_policy_inspected",correlation);
        const [rows,instruments,feeds]=await Promise.all([new StagingPolicy(this.pool).list(),
          this.pool.query("SELECT id,symbol,display_name FROM vexel_live.catalogue_instruments ORDER BY symbol LIMIT 500"),
          ["operations","dealing"].includes(actor.role) ? this.market.monitor() : Promise.resolve([])]);
        reply(response,200,{role:actor.role,rows,instruments:instruments.rows,feeds});return true;
      }
      const [,policyAction]=path.match(/^\/v1\/live\/operations\/staging-policy\/(propose|review|reject|return|finance|activate|retire|suspend|resume)$/) ?? [];
      if (this.staging && policyAction && request.method==="POST") {
        if (actor.role!==staffPolicyRoles[policyAction]) {reply(response,403,{status:"forbidden"});return true;}
        let body:Body;
        try {body=await read(request);} catch {reply(response,400,{status:"invalid_body"});return true;}
        const result=await new StagingPolicy(this.pool).execute(policyAction,actor.id,correlation,body);
        reply(response,result.status==="recorded" ? 200 : result.status==="conflict" ? 409 : 400,result);return true;
      }
      if (path==="/v1/live/operations/catalogue" && request.method==="GET") {
        if (!["operations","dealing","finance"].includes(actor.role)) {reply(response,403,{status:"forbidden"});return true;}
        await this.auth.accessEvent(actor,"instrument_catalogue_inspected",correlation);
        const {rows}=await this.pool.query(`SELECT i.*,coalesce(v.versions,'[]') AS "activeVersions"
          FROM vexel_live.catalogue_instruments i LEFT JOIN LATERAL (
            SELECT jsonb_agg(jsonb_build_object('id',s.id,'kind',s.kind,'effectiveWindow',s.effective_window,'terms',s.terms)
              ORDER BY s.kind) AS versions FROM vexel_live.effective_trading_versions s WHERE s.instrument_id=i.id
          ) v ON true ORDER BY i.symbol LIMIT 500`);
        reply(response,200,{rows});return true;
      }
      if (path==="/v1/live/operations/staging-automation" && request.method==="GET" && this.staging) {
        if (actor.role!=="operations" && actor.role!=="dealing") {reply(response,403,{status:"forbidden"});return true;}
        await this.auth.accessEvent(actor,"staging_automation_inspected",correlation);
        reply(response,200,await this.staging.instructions.status());return true;
      }
      if (path==="/v1/live/operations/staging-fx" && request.method==="GET" && this.staging) {
        if (actor.role!=="operations") {reply(response,403,{status:"forbidden"});return true;}
        await this.auth.accessEvent(actor,"staging_fx_inspected",correlation);
        reply(response,200,await this.staging.fxStatus());return true;
      }
      if (path==="/v1/live/operations/staging-financing" && request.method==="GET" && this.staging) {
        if (actor.role!=="operations") {reply(response,403,{status:"forbidden"});return true;}
        await this.auth.accessEvent(actor,"staging_financing_inspected",correlation);
        reply(response,200,await this.staging.financing.status());return true;
      }
      if (path==="/v1/live/operations/staging-accounting/inspect" && request.method==="POST" && this.staging) {
        if (actor.role!=="operations" && actor.role!=="finance") {reply(response,403,{status:"forbidden"});return true;}
        let body:Body;
        try {body=await read(request);} catch {reply(response,400,{status:"invalid_body"});return true;}
        const account=field(body,"accountId"),reason=field(body,"reason").trim();
        if (!uuid.test(account) || !reason || reason.length>500) {reply(response,400,{status:"invalid_request"});return true;}
        const report=await this.staging.inspectAccounting(account,actor.id,correlation,reason);
        reply(response,report ? 200 : 404,report ?? {status:"account_unavailable"});return true;
      }
      const [,fxAction]=path.match(/^\/v1\/live\/operations\/staging-fx-exposure\/(inspect|preview|request|approve|reject|cancel)$/) ?? [];
      if (fxAction && request.method==="POST" && this.staging) {
        if (["approve","reject"].includes(fxAction) ? actor.role!=="finance" : ["request","cancel"].includes(fxAction) ? actor.role!=="operations" :
          actor.role!=="operations" && actor.role!=="finance") {reply(response,403,{status:"forbidden"});return true;}
        let body:Body;
        try {body=await read(request);} catch {reply(response,400,{status:"invalid_body"});return true;}
        const reason=field(body,"reason").trim(),id=field(body,"requestId"),exposure=field(body,"exposureId"),
          account=field(body,"accountId"),original=field(body,"original"),fingerprint=field(body,"approvalFingerprint");
        if (!reason || reason.length>500 ||
          (fxAction==="inspect" && !uuid.test(account)) ||
          (["preview","request"].includes(fxAction) && (!uuid.test(exposure) || !/^\d{1,16}(?:\.\d{1,10})?$/.test(original)
            || !/[1-9]/.test(original))) ||
          (["request","approve","reject","cancel"].includes(fxAction) && !uuid.test(id)) ||
          (fxAction==="approve" && !/^[a-f0-9]{64}$/.test(fingerprint))) {
          reply(response,400,{status:"invalid_request"});return true;
        }
        const service=this.staging.fxExposure;
        if (fxAction==="inspect") {reply(response,200,{rows:await service.inspect(account,actor.id,reason,correlation)});return true;}
        if (fxAction==="preview") {
          const preview=await service.previewAsStaff(exposure,original,actor.id,reason,correlation);
          reply(response,preview ? 200 : 409,preview ?? {status:"unavailable"});return true;
        }
        const accepted=fxAction==="request" ? await service.request(id,exposure,actor.id,reason,original) :
          fxAction==="approve" ? await service.approve(id,actor.id,reason,correlation,fingerprint) :
            await service.dispose(id,actor.id,fxAction==="reject" ? "rejected" : "cancelled",reason,correlation);
        reply(response,accepted ? 200 : 409,{status:accepted ? "recorded" : "unavailable"});return true;
      }
      const [,controlled,action]=path.match(/^\/v1\/live\/operations\/reference\/([^/]+)\/(suspend|resume)$/) ?? [];
      if (controlled && request.method==="POST") {
        if (actor.role!=="operations") {reply(response,403,{status:"forbidden"});return true;}
        let reason:string;
        try {reason=field(await read(request),"reason").trim();} catch {reason="";}
        if (!uuid.test(controlled) || !reason || reason.length>500) {reply(response,400,{status:"invalid_request"});return true;}
        const requested=action==="suspend" ? "suspended" : "resumed";
        const {rows:[outcome]}=await this.pool.query("SELECT vexel_live.control_reference($1,$2,$3,$4,$5) AS applied",
          [controlled,actor.id,requested,reason,correlation]);
        reply(response,outcome.applied ? 200 : 409,{status:outcome.applied ? requested : "recovery_unverified"});
        return true;
      }
      const [,permission]=path.match(/^\/v1\/live\/operations\/reference\/([^/]+)\/retire$/) ?? [];
      if (permission && request.method==="POST") {
        if (actor.role!=="policy_activator") { reply(response,403,{status:"forbidden"});return true; }
        let reason:string;
        try { reason=field(await read(request),"reason").trim(); } catch { reason=""; }
        if (!uuid.test(permission) || !reason || reason.length>500) { reply(response,400,{status:"invalid_request"});return true; }
        const {rows:[change]}=await this.pool.query("SELECT vexel_live.retire_reference($1,$2,$3,$4) AS retired",
          [permission,actor.id,reason,correlation]);
        reply(response,change.retired ? 200 : 409,{status:change.retired ? "retired" : "unavailable"});return true;
      }
      if (path==="/v1/live/operations/market" && request.method==="GET") {
        if (actor.role!=="operations" && actor.role!=="dealing") { reply(response,403,{status:"forbidden"});return true; }
        await this.auth.accessEvent(actor,"provider_monitor_read",correlation);
        reply(response,200,{environment:"live",providers:await this.market.monitor(),webSocketConnections:this.sockets.clients.size});return true;
      }
      if (actor.role!=="customer") { reply(response,403,{status:"forbidden"});return true; }
      if (this.staging && path==="/v1/live/account-products" && request.method==="GET") {
        reply(response,200,{environment:this.environment,rows:await new StagingAccounts(this.pool).options(actor.id)});return true;
      }
      if (this.staging && request.method==="POST" && (path==="/v1/live/accounts" || /^\/v1\/live\/accounts\/[^/]+\/deactivate$/.test(path))) {
        const stagingAccounts=new StagingAccounts(this.pool);
        if (path==="/v1/live/accounts") {
          let body:Body;
          try {body=await read(request);} catch {reply(response,400,{status:"invalid_body"});return true;}
          const result=await stagingAccounts.create(actor.id,correlation,{policy:field(body,"policy"),currency:field(body,"currency"),
            leverage:field(body,"leverage"),key:field(body,"key")});
          reply(response,result.status==="created"?200:409,result);return true;
        }
        const account=path.split("/")[4];
        if (!uuid.test(account)) {reply(response,404,{status:"not_found"});return true;}
        const result=await stagingAccounts.close(actor.id,account,correlation);
        reply(response,result.status==="closed"?200:result.status==="not_found"?404:409,result);return true;
      }
      if (path==="/v1/live/security/sessions" && request.method==="GET") {
        reply(response,200,{environment:this.environment,sessions:await this.auth.sessions(actor,access)});return true;
      }
      const revoke=path.match(/^\/v1\/live\/security\/sessions\/([^/]+)\/revoke$/);
      if (request.method==="POST" && revoke && uuid.test(revoke[1])) {
        const revoked=await this.auth.revokeSession(actor,revoke[1],correlation);
        reply(response,revoked?200:404,{status:revoked?"revoked":"not_found"});return true;
      }
      if (request.method==="POST" && ["/v1/live/security/mfa/setup","/v1/live/security/mfa/confirm","/v1/live/security/mfa/recovery-codes"].includes(path)) {
        let body:Body;
        try { body=await read(request); } catch { reply(response,400,{status:"invalid_body"});return true; }
        if (path.endsWith("/setup")) {
          const enrollment=await this.auth.mfaEnrollment(actor,field(body,"password"),correlation);
          reply(response,enrollment ? 200 : 400,enrollment ?? {status:"enrollment_unavailable"});return true;
        }
        const result=path.endsWith("/recovery-codes")
          ? await this.auth.regenerateRecoveryCodes(actor,field(body,"password"),field(body,"otp"),correlation)
          : await this.auth.confirmMfa(actor,field(body,"otp"),correlation);
        reply(response,result ? 200 : 400,result ? {status:"confirmed",...result} : {status:"invalid_challenge"});return true;
      }
      if (path==="/v1/live/profile" && request.method==="GET") {
        const {rows:[profile]}=await this.pool.query("SELECT email,verified FROM vexel_live.credentials WHERE identity_id=$1",[actor.id]);
        reply(response,200,{environment:this.environment,profile:{id:actor.id,...profile}});return true;
      }
      if (path==="/v1/live/accounts" && request.method==="GET") {
        reply(response,200,{environment:this.environment,accounts:await this.accounts(actor.id)});return true;
      }
      if (path==="/v1/live/instruments" && request.method==="GET") {
        reply(response,200,{environment:this.environment,instruments:await this.instruments()});return true;
      }
      if (path==="/v1/live/charts" && request.method==="GET") {
        const query=new URL(request.url!,"http://localhost").searchParams;
        const instrument=query.get("instrument") ?? "",frame=query.get("frame") ?? "";
        reply(response,200,{environment:this.environment,...(this.staging
          ? {classification:"test_fixture",bars:await this.staging.chart(instrument,frame)}
          : await this.market.history(instrument,frame))});
        return true;
      }
      const [,account,resource]=path.match(/^\/v1\/live\/accounts\/([^/]+)\/(positions|history|orders|transactions|requotes|close|valuation|estimate|instructions|financing)$/) ?? [];
      if (!account || !uuid.test(account)) { reply(response,404,{status:"not_found"});return true; }
      const allowed=await this.pool.query("SELECT 1 FROM vexel_live.accounts WHERE id=$1 AND customer_id=$2",[account,actor.id]);
      if (!allowed.rowCount) {
        await this.auth.accessEvent(actor,"account_access_denied",correlation);
        reply(response,404,{status:"not_found"});return true;
      }
      if (request.method==="POST" && ["orders","requotes","close"].includes(resource)) {
        if (this.staging) {
          let body:Body;
          try { body=await read(request); } catch { reply(response,400,{status:"invalid_body"});return true; }
          const key=request.headers["idempotency-key"];
          const result=await this.staging.submit(access,account,resource,body,typeof key==="string" ? key : "");
          reply(response,200,result);return true;
        }
        await this.auth.accessEvent(actor,"trading_request_release_blocked",correlation);
        reply(response,409,{status:"live_release_blocked"});return true;
      }
      if (resource==="instructions" && this.staging) {
        if (request.method==="GET") {
          reply(response,200,{environment:this.environment,rows:await this.staging.instructions.list(account)});return true;
        }
        if (request.method==="POST") {
          let body:Body;
          try {body=await read(request);} catch {reply(response,400,{status:"invalid_body"});return true;}
          const key=request.headers["idempotency-key"];
          const result=await this.staging.instructions.command(account,{customerId:actor.id,correlationId:correlation},
            typeof key==="string" ? key : "",body);
          reply(response,200,result);return true;
        }
      }
      if (request.method==="POST" && resource==="estimate" && this.staging) {
        let body:Body;
        try {body=await read(request);} catch {reply(response,400,{status:"invalid_body"});return true;}
        reply(response,200,await this.staging.estimate(account,field(body,"instrument"),field(body,"lots"),
          field(body,"side"),field(body,"holdingDays")));return true;
      }
      if (request.method==="GET" && resource==="valuation" && this.staging) {
        reply(response,200,{environment:this.environment,valuation:await this.staging.valuation(account)});return true;
      }
      if (request.method==="GET" && resource==="financing" && this.staging) {
        reply(response,200,{environment:this.environment,rows:await this.staging.financing.history(account)});return true;
      }
      if (request.method!=="GET") { reply(response,405,{status:"method_not_allowed"});return true; }
      const statements:Record<string,string>={
        positions:"SELECT position_id,instrument_id,trim_scale(remaining)::text AS remaining,margin::text FROM vexel_live.positions WHERE account_id=$1 AND remaining<>0 LIMIT 100",
        history:`SELECT f.position_id,o.instrument_id,f.price::text,f.delta::text,f.pnl::text,f.commission::text,f.fx_evidence,f.executed_at
          FROM vexel_live.fills f JOIN vexel_live.orders o ON o.id=f.order_id WHERE o.account_id=$1 ORDER BY f.executed_at DESC LIMIT 100`,
        orders:`SELECT id,instrument_id,decision,reason,created_at FROM vexel_live.orders WHERE account_id=$1 ORDER BY created_at DESC LIMIT 100`,
        transactions:`SELECT event_id,kind,amount::text,currency,created_at FROM vexel_live.journals
          WHERE account_id=$1 AND book='customer' ORDER BY id DESC LIMIT 100`,
        requotes:`SELECT q.id,q.quote_id,q.price::text,q.expires_at,r.decision FROM vexel_live.requote_offers q
          JOIN vexel_live.orders o ON o.id=q.original_order_id LEFT JOIN vexel_live.requote_resolutions r ON r.offer_id=q.id
          WHERE o.account_id=$1 ORDER BY q.offered_at DESC LIMIT 100`,
      };
      if (!statements[resource]) { reply(response,404,{status:"not_found"});return true; }
      await this.auth.accessEvent(actor,"account_records_read",correlation);
      reply(response,200,{environment:this.environment,rows:(await this.pool.query(statements[resource],[account])).rows});
    } catch {
      reply(response,503,{status:"unavailable"});
    }
    return true;
  }

  private async accounts(customer:string) {
    return (await this.pool.query(`SELECT a.account_id,a.currency,a.eligible,a.decision,b.balance::text,
      c.policy_id AS "productPolicyId",c.account_type AS "accountType",
      vexel_live.current_product_leverage(a.account_id,clock_timestamp()) AS leverage,
      vexel_live.staging_initial_deposit(a.account_id) AS "initialDeposit",
      vexel_live.staging_maintenance_balance(a.account_id) AS "maintenanceBalance",
      m.used_margin::text,CASE WHEN m.open_positions=0 THEN b.balance::text END AS equity,
      CASE WHEN m.open_positions=0 THEN b.balance::text END AS free_margin,'blocked' AS trading
      FROM vexel_live.current_account_eligibility a JOIN vexel_live.balances b USING(account_id)
      LEFT JOIN vexel_live.staging_account_configurations c USING(account_id)
      CROSS JOIN LATERAL (SELECT coalesce(sum(p.margin),0) AS used_margin,count(*) AS open_positions FROM vexel_live.positions p
        WHERE p.account_id=a.account_id AND p.remaining<>0) m
      WHERE a.customer_id=$1 ORDER BY a.account_id LIMIT 100`,[customer])).rows;
  }

  attach(server:Server,origins:string[]) {
    server.on("upgrade",(request,socket,head)=>{
      if (request.url!=="/v1/live/stream" || !request.headers.origin || !origins.includes(request.headers.origin)
        || this.sockets.clients.size>=100) { socket.destroy();return; }
      this.sockets.handleUpgrade(request,socket,head,ws=>this.subscribe(ws));
    });
  }

  private subscribe(ws:WebSocket) {
    let token="";
    let accountId="";
    let active=false;
    let last="";
    const deadline=setTimeout(()=>{if (!token) ws.close(1008,"Authentication required");},5000);
    const publish=async()=>{
      if (!token || active || ws.readyState!==WebSocket.OPEN) return;
      active=true;
      try {
        const actor=await this.auth.principal(token);
        if (actor?.role!=="customer") { ws.close(1008,"Authentication required");return; }
        const accounts=await this.accounts(actor.id);
        if (accountId && !accounts.some(row=>row.account_id===accountId)) {
          await this.auth.accessEvent(actor,"subscription_account_denied",randomUUID());
          ws.close(1008,"Account unavailable");return;
        }
        const account=accountId ? (await this.pool.query(`SELECT
          (SELECT coalesce(jsonb_agg(x),'[]') FROM (SELECT position_id,instrument_id,trim_scale(remaining)::text AS remaining,margin::text
            FROM vexel_live.positions WHERE account_id=$1 AND remaining<>0 ORDER BY position_id LIMIT 100) x) AS positions,
          (SELECT coalesce(jsonb_agg(x),'[]') FROM (SELECT id,decision,reason,created_at FROM vexel_live.orders
            WHERE account_id=$1 ORDER BY created_at DESC LIMIT 100) x) AS orders,
          (SELECT coalesce(jsonb_agg(x),'[]') FROM (SELECT q.id,q.quote_id,q.price::text,q.expires_at,r.decision
            FROM vexel_live.requote_offers q JOIN vexel_live.orders o ON o.id=q.original_order_id
            LEFT JOIN vexel_live.requote_resolutions r ON r.offer_id=q.id
            WHERE o.account_id=$1 ORDER BY q.offered_at DESC LIMIT 100) x) AS requotes`,[accountId])).rows[0] : undefined;
        const detail=this.staging && accountId ? (await this.pool.query(`SELECT
          (SELECT coalesce(jsonb_agg(x),'[]') FROM (SELECT event_id,kind,amount::text,currency,created_at FROM vexel_live.journals
            WHERE account_id=$1 AND book='customer' ORDER BY id DESC LIMIT 100) x) AS transactions,
          (SELECT coalesce(jsonb_agg(x),'[]') FROM (SELECT f.position_id,o.instrument_id,f.price::text,f.delta::text,
            f.pnl::text,f.commission::text,f.fx_evidence,f.executed_at FROM vexel_live.fills f JOIN vexel_live.orders o ON o.id=f.order_id
            WHERE o.account_id=$1 ORDER BY f.executed_at DESC LIMIT 100) x) AS history,
          (SELECT coalesce(max(sequence),0)::text FROM vexel_live.terminal_events WHERE account_id=$1 OR kind='quote') AS sequence`,[accountId])).rows[0] : {};
        const snapshots=JSON.stringify({type:"snapshot",environment:this.environment,instruments:await this.instruments(),accounts,
          ...(account ? {accountId,...account,...detail} : {}),
          ...(this.staging && accountId ? {valuation:await this.staging.valuation(accountId),financing:await this.staging.financing.history(accountId),
            instructions:await this.staging.instructions.list(accountId)} : {})});
        if (ws.bufferedAmount>128*1024) ws.close(1013,"Consumer too slow");
        else if (snapshots!==last && ws.readyState===WebSocket.OPEN) { ws.send(snapshots);last=snapshots; }
      } catch { ws.close(1011,"Snapshot unavailable"); } finally { active=false; }
    };
    ws.once("message",data=>{
      try {
        const input=JSON.parse(data.toString());
        if (typeof input.accessToken!=="string" || !input.accessToken) { ws.close(1008,"Authentication required");return; }
        if (input.accountId!==undefined && (typeof input.accountId!=="string" || !uuid.test(input.accountId))) {
          ws.close(1008,"Invalid account");return;
        }
        accountId=input.accountId ?? "";
        token=input.accessToken;
        void publish();
      } catch { ws.close(1008,"Authentication required"); }
    });
    ws.on("error",()=>ws.terminate());
    const kick=()=>void publish();
    this.refresh.add(kick);
    const timer=setInterval(kick,this.staging ? 3000 : 1000);
    ws.once("close",()=>{this.refresh.delete(kick);clearInterval(timer);clearTimeout(deadline);});
  }

  close(){ for (const socket of this.sockets.clients) socket.terminate(); this.sockets.close(); }
}

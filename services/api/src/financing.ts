import { BadRequestException, Controller, Get, Injectable, Param, Post, ParseUUIDPipe, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { accountConversionPolicy, financeVersion } from "./fx";
import { Roles } from "./auth";
import { Context, type ApiContext } from "./context";
import { audit, Database, lockActor } from "./database";
import { prepareCharge, postCharge } from "./charges";

interface Window { at: string; until: string; recoverUntil?: string; multiplier: number }
const signed = /^-?(?:0|[1-9][0-9]{0,12})(?:\.[0-9]{1,12})?$/;

@Injectable()
export class FinancingService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private readonly logger=new Logger(FinancingService.name);

  constructor(private readonly db: Database) {}

  onApplicationBootstrap() {
    const actor=process.env.ROLLOVER_SERVICE_ACTOR;
    if (actor && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(actor)) {
      const tick=()=>{
        if (this.pending) return;
        this.pending=this.scheduled(actor).catch(()=>this.logger.error("Scheduled rollover failed")).finally(()=>{this.pending=undefined;});
      };
      this.timer=setInterval(tick,15000);
      this.timer.unref();
      tick();
    }
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.pending;
  }

  private async scheduled(actorId:string) {
    const allowed=await this.db.transaction(async client=>{
      const approved=await financeVersion(client,"rollover_runner",actorId);
      return approved?.terms.enabled===true;
    });
    if (!allowed) return;
    const {rows}=await this.db.pool.query<{id:string}>("SELECT id FROM vexel.effective_finance_versions WHERE kind='financing' ORDER BY id");
    for (const {id} of rows) {
      try {
        const result=await this.run({actor:{id:actorId,role:"operations",tokenHash:""},correlation:randomUUID()},id,true);
        if (result.unavailable.length) this.logger.warn(`Rollover exceptions recorded for policy ${id}`);
      } catch { this.logger.error(`Rollover policy failed: ${id}`); }
    }
  }

  async run(ctx: ApiContext, ruleId: string, service=false) {
    const {rows:[rule]}=await this.db.pool.query(`SELECT id,scope,terms,starts_at,ends_at
      FROM vexel.effective_finance_versions WHERE id=$1 AND kind='financing'`,[ruleId]);
    if (!rule) throw new BadRequestException("Financing policy is unavailable");
    const {zone,windows,longRate,shortRate,method}=rule.terms;
    if (typeof zone!=="string" || !Array.isArray(windows)
      || ![longRate,shortRate].every(rate=>typeof rate==="string" && signed.test(rate))
      || !["fixed","points","percentage"].includes(method)
      || (method==="percentage" && rule.terms.basis!=="entry_notional")) {
      throw new BadRequestException("Unsupported financing schedule");
    }
    try { new Intl.DateTimeFormat("en",{timeZone:zone}); }
    catch { throw new BadRequestException("Financing timezone is invalid"); }
    const {rows:[clock]}=await this.db.pool.query<{now:Date}>("SELECT clock_timestamp() AS now");
    const due:Window[]=windows.filter((window: Window)=>{
      if (!window || ![window.at,window.until].every(value=>typeof value==="string"
        && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)))
        || ![1,3].includes(window.multiplier) || Date.parse(window.at)>=Date.parse(window.until)
        || (window.recoverUntil!==undefined && (!/(?:Z|[+-]\\d{2}:\\d{2})$/.test(window.recoverUntil)
          || !(Date.parse(window.recoverUntil)>=Date.parse(window.until))))) {
        throw new BadRequestException("Invalid approved rollover window");
      }
      return Date.parse(window.at)>=rule.starts_at.getTime() && Date.parse(window.at)<rule.ends_at.getTime()
        && Date.parse(window.at)<=clock.now.getTime();
    });
    const posted:string[]=[];
    const unavailable:string[]=[];
    for (const window of due) {
      const cutoff=new Date(window.at);
      const {rows}=await this.db.pool.query<{position_id:string;account_id:string}>(`SELECT DISTINCT o.account_id,f.position_id
        FROM vexel.execution_fills f JOIN vexel.order_decisions o ON o.id=f.order_id
        JOIN vexel.trading_versions s ON s.id=f.contract_version
        WHERE s.terms->>'financingScope'=$1 AND f.executed_at<=$2 ORDER BY o.account_id,f.position_id`,[rule.scope,cutoff]);
      for (const candidate of rows) {
        const outcome=await this.db.transaction(async client=>{
          if (service) {
            const actor=await client.query("SELECT 1 FROM vexel.users WHERE id=$1 AND role='operations' AND status='active' FOR SHARE",[ctx.actor.id]);
            const permission=await financeVersion(client,"rollover_runner",ctx.actor.id);
            if (!actor.rowCount || permission?.terms.enabled!==true) throw new Error("Rollover service has no authority");
          } else await lockActor(client,ctx.actor);
          const {rows:[account]}=await client.query("SELECT currency FROM vexel.trading_accounts WHERE id=$1 FOR UPDATE",[candidate.account_id]);
          const {rows:[position]}=await client.query(`SELECT p.remaining_lots::text,p.contract_version,opening.price::text,
            s.terms FROM vexel.execution_fills p JOIN vexel.execution_fills opening
              ON opening.position_id=p.position_id AND opening.position_version=1
            JOIN vexel.trading_versions s ON s.id=p.contract_version
            WHERE p.position_id=$1 AND p.executed_at<=$2 ORDER BY p.position_version DESC LIMIT 1`,[candidate.position_id,cutoff]);
          if (!account || !position || !/[1-9]/.test(position.remaining_lots)) return "skipped";
          if (method==="percentage" && (position.terms.profitCurrency!==rule.terms.currency
            || typeof position.terms.contractSize!=="string" || !signed.test(position.terms.contractSize))) return "unavailable";
          if (method==="points" && (position.terms.profitCurrency!==rule.terms.currency
            || typeof position.terms.tickValue!=="string" || !signed.test(position.terms.tickValue))) return "unavailable";
          if ((await client.query("SELECT 1 FROM vexel.trade_charges WHERE position_id=$1 AND rollover_at=$2",
            [candidate.position_id,cutoff])).rowCount) return "skipped";
          if (clock.now.getTime()>=Date.parse(window.recoverUntil ?? window.until)) {
            await client.query(`INSERT INTO vexel.rollover_alerts (rule_id,position_id,cutoff,reason)
              VALUES ($1,$2,$3,'window_expired') ON CONFLICT DO NOTHING`,[ruleId,candidate.position_id,cutoff]);
            return "unavailable";
          }
          const {rows:[calculation]}=await client.query(`SELECT trim_scale(abs($1::numeric)*$2::numeric*$3::numeric*
            CASE $4 WHEN 'points' THEN $5::numeric WHEN 'percentage' THEN $6::numeric*$7::numeric*0.01
            ELSE 1 END)::text AS amount`,[position.remaining_lots,position.remaining_lots.startsWith("-")?shortRate:longRate,
            window.multiplier,method,position.terms.tickValue ?? "0",position.price,position.terms.contractSize ?? "0"]);
          const fx=await accountConversionPolicy(client,candidate.account_id,account.currency);
          const plan=fx && await prepareCharge(client,rule,"financing",account.currency,calculation.amount,{cutoff:window.at,
            lots:position.remaining_lots,entry:position.price,contractVersion:position.contract_version,multiplier:window.multiplier,zone},cutoff,fx);
          if (!plan) {
            await client.query(`INSERT INTO vexel.rollover_alerts (rule_id,position_id,cutoff,reason)
              VALUES ($1,$2,$3,'inputs_unavailable') ON CONFLICT DO NOTHING`,[ruleId,candidate.position_id,cutoff]);
            return "unavailable";
          }
          const id=await postCharge(client,plan,candidate.account_id,candidate.position_id,null,cutoff);
          if (id) await audit(client,ctx.actor.id,"financing.accrued","trade_charge",id,ctx.correlation,{ruleId,positionId:candidate.position_id,cutoff});
          return id ?? "skipped";
        }).catch(async ()=>{
          await this.db.pool.query(`INSERT INTO vexel.rollover_alerts (rule_id,position_id,cutoff,reason)
            VALUES ($1,$2,$3,'processing_failed') ON CONFLICT DO NOTHING`,[ruleId,candidate.position_id,cutoff]);
          return "unavailable";
        });
        if (outcome==="unavailable") unavailable.push(candidate.position_id);
        else if (outcome!=="skipped") posted.push(outcome);
      }
    }
    return {mode:"demo",posted,unavailable};
  }
}

@Controller("admin/financing")
export class FinancingController {
  constructor(private readonly financing:FinancingService,private readonly db:Database) {}
  @Roles("operations")
  @Post("policies/:id/rollover")
  run(@Context() ctx:ApiContext,@Param("id",new ParseUUIDPipe()) id:string) {
    return this.financing.run(ctx,id);
  }

  @Roles("operations","finance","auditor")
  @Get("policies/:id/exceptions")
  async exceptions(@Param("id",new ParseUUIDPipe()) id:string) {
    const {rows}=await this.db.pool.query(`SELECT a.position_id AS "positionId",a.cutoff,a.reason,a.first_seen AS "firstSeen",
      EXISTS (SELECT 1 FROM vexel.trade_charges c WHERE c.position_id=a.position_id AND c.rollover_at=a.cutoff) AS resolved
      FROM vexel.rollover_alerts a WHERE a.rule_id=$1 ORDER BY a.first_seen DESC LIMIT 100`,[id]);
    return {mode:"demo",exceptions:rows};
  }
}

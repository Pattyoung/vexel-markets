import { randomUUID } from "node:crypto";
import { BadRequestException, Controller, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { Roles } from "./auth";
import { Context, type ApiContext } from "./context";
import { audit, Database, lockActor } from "./database";
import { chargeChart } from "./charges";
import { currencyVersion, isCurrency } from "./fx";

interface Fraction { n: bigint; d: bigint }
function gcd(a: bigint,b: bigint) {
  if (a<0n) a=-a;
  while (b) [a,b]=[b,a%b];
  return a;
}
function add(a: Fraction,b: Fraction) {
  const n=a.n*b.d+b.n*a.d, d=a.d*b.d, divisor=gcd(n,d);
  return {n:n/divisor,d:d/divisor};
}

export function realizeResiduals(carry: {n:string;d:string}, inputs: {n:string;d:string}[], precision: number) {
  const exact=inputs.reduce((total,row)=>add(total,{n:BigInt(row.n),d:BigInt(row.d)}),
    {n:BigInt(carry.n),d:BigInt(carry.d)});
  const multiplier=10n**BigInt(precision);
  const units=exact.n*multiplier/exact.d;
  const remaining=add(exact,{n:-units,d:multiplier});
  const absolute=(units<0n ? -units : units).toString().padStart(precision+1,"0");
  const amount=(units<0n ? "-" : "")+(precision ? absolute.slice(0,-precision)+"."+absolute.slice(-precision) : absolute);
  return {amount,n:exact.n.toString(),d:exact.d.toString(),carryN:remaining.n.toString(),carryD:remaining.d.toString()};
}

@Controller("admin/rounding")
export class RoundingController {
  constructor(private readonly db: Database) {}

  @Roles("operations")
  @Post("policies/:id/realize")
  async realize(@Context() ctx:ApiContext,@Param("id",new ParseUUIDPipe()) id:string) {
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const {rows:[rule]}=await client.query(`SELECT terms FROM vexel.effective_finance_versions
        WHERE kind='residual' AND id=$1`,[id]);
      if (!rule || rule.terms.mode!=="toward_zero" || rule.terms.orientation!=="positive_rounding_debit" || !isCurrency(rule.terms.currency)) {
        throw new BadRequestException("Rounding policy is unavailable");
      }
      const {currency,chartScope}=rule.terms;
      const chart=await chargeChart(client,chartScope);
      const version=await currencyVersion(client,currency);
      if (!chart || !version) throw new BadRequestException("Approved chart and currency are required");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74032854))",[chart.id+":"+currency]);
      const {rows:[last]}=await client.query(`SELECT carry_numerator::text AS n,carry_denominator::text AS d
        FROM vexel.rounding_batches WHERE chart_id=$1 AND currency=$2 ORDER BY sequence DESC LIMIT 1`,[chart.id,currency]);
      const {rows:inputs}=await client.query<{id:string;n:string;d:string}>(`SELECT c.id,
        c.evidence->'account'->>'residualNumerator' AS n,c.evidence->'account'->>'residualDenominator' AS d
        FROM vexel.trade_charges c LEFT JOIN vexel.rounding_inputs i ON i.charge_id=c.id
        WHERE c.chart_id=$1 AND c.account_currency=$2 AND i.charge_id IS NULL
        ORDER BY c.created_at,c.id LIMIT 200`,[chart.id,currency]);
      if (!inputs.length) return {mode:"demo",posted:false};
      const result=realizeResiduals(last ?? {n:"0",d:"1"},inputs,version.precision);
      const [debit,credit]=result.amount.startsWith("-")
        ? [chart.codes.fxClearing,chart.codes.rounding] : [chart.codes.rounding,chart.codes.fxClearing];
      const batchId=randomUUID();
      await client.query(`INSERT INTO vexel.rounding_batches (id,rule_id,chart_id,currency,currency_version,
        amount,numerator,denominator,carry_numerator,carry_denominator,debit,credit)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[batchId,id,chart.id,currency,version.id,
        result.amount,result.n,result.d,result.carryN,result.carryD,debit,credit]);
      await client.query("INSERT INTO vexel.rounding_inputs SELECT $1,unnest($2::uuid[])",[batchId,inputs.map(input=>input.id)]);
      await audit(client,ctx.actor.id,"rounding.realized","rounding_batch",batchId,ctx.correlation,{amount:result.amount,currency,ruleId:id});
      return {mode:"demo",posted:true,id:batchId,amount:result.amount,carry:{numerator:result.carryN,denominator:result.carryD}};
    });
  }
}

import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { financeVersion, isCurrency, settlement, type FinanceVersion } from "./fx";

const chartKeys = ["customerCash","customerTrading","openValuation","realizedProfit","dealingProfit",
  "commission","spread","financingIncome","financingExpense","swapIncome","swapExpense",
  "fxProfit","fxClearing","paymentClearing","depositLiability","withdrawalLiability","rounding","adjustment",
  "customerClearing","functionalReporting"] as const;
const code = /^[a-z_][a-z_0-9]{0,99}$/;
const signed = /^-?(?:0|[1-9][0-9]{0,12})(?:\.[0-9]{1,12})?$/;

export async function chargeChart(client: PoolClient, scope: unknown) {
  if (typeof scope!=="string") return undefined;
  const chart=await financeVersion(client,"chart",scope);
  if (!chart || !isCurrency(chart.terms.functionalCurrency)) return undefined;
  const pairs=chartKeys.map(key=>[key,chart.terms[key]] as const);
  if (!pairs.every(([,value])=>typeof value==="string" && code.test(value))
      || new Set(pairs.map(([,value])=>value)).size!==pairs.length) return undefined;
  return {id:chart.id,functional:chart.terms.functionalCurrency,codes:Object.fromEntries(pairs) as Record<typeof chartKeys[number],string>};
}

export type ChargePlan = NonNullable<Awaited<ReturnType<typeof prepareCharge>>>;
export async function prepareCharge(client: PoolClient, rule: FinanceVersion, kind: "commission" | "financing",
  accountCurrency: string, originalDelta: string, input: Record<string,unknown>, at: Date, accountingPolicy?:FinanceVersion) {
  const chart=await chargeChart(client,rule.terms.chartScope);
  const policy=accountingPolicy ?? await financeVersion(client,"conversion",accountCurrency);
  if (!chart || !policy || chart.functional!==policy.terms.functionalCurrency || !isCurrency(rule.terms.currency)) return undefined;
  const fx=await settlement(client,policy,rule.terms.currency,accountCurrency,originalDelta,at);
  if (!fx) return undefined;
  const income = kind==="commission" ? chart.codes.commission
    : rule.terms.category==="swap"
      ? (originalDelta.startsWith("-") ? chart.codes.swapIncome : chart.codes.swapExpense)
      : (originalDelta.startsWith("-") ? chart.codes.financingIncome : chart.codes.financingExpense);
  return {ruleId:rule.id,chartId:chart.id,kind,accountCurrency,fx,
    input,customerLiability:chart.codes.customerTrading,customerClearing:chart.codes.customerClearing,
    brokerIncome:income,brokerClearing:chart.codes.fxClearing,brokerFunctional:chart.codes.functionalReporting};
}

export async function commission(client: PoolClient, scope: string, accountCurrency: string,
  profitCurrency: string, phase: "open" | "close", lots: string, price: string, size: string, at: Date, accountingPolicy?:FinanceVersion) {
  const rule=await financeVersion(client,"commission",scope);
  if (!rule) return undefined;
  const {method,rate,minimum,chargeOn}=rule.terms;
  if (!["per_lot","per_side","round_turn","percentage"].includes(String(method))
      || !["open","close","both"].includes(String(chargeOn))
      || (method==="round_turn" && chargeOn!=="open")
      || (method==="percentage" && rule.terms.currency!==profitCurrency)
      || typeof rate!=="string" || typeof minimum!=="string" || !signed.test(rate) || !signed.test(minimum)
      || rate.startsWith("-") || minimum.startsWith("-")) return undefined;
  const applies=chargeOn===phase || chargeOn==="both";
  const {rows:[result]}=await client.query(`SELECT trim_scale(CASE WHEN NOT $7::boolean THEN 0 ELSE
    -greatest($5::numeric,CASE $6 WHEN 'per_side' THEN $4::numeric WHEN 'percentage'
      THEN $1::numeric*$2::numeric*$3::numeric*$4::numeric*0.01 ELSE $1::numeric*$4::numeric END) END)::text AS amount`,
  [lots,price,size,rate,minimum,method,applies]);
  return prepareCharge(client,rule,"commission",accountCurrency,result.amount,{phase,lots,price,size,applies},at,accountingPolicy);
}

export async function postCharge(client: PoolClient, plan: ChargePlan, account: string,
  position: string, execution: string | null, rollover: Date | null) {
  const id=randomUUID();
  const {fx,ruleId,chartId,kind,accountCurrency,input,customerLiability,customerClearing,brokerIncome,brokerClearing,brokerFunctional}=plan;
  const {rows:[inserted]}=await client.query(`INSERT INTO vexel.trade_charges
    (id,account_id,execution_id,position_id,chart_id,rule_id,kind,rollover_at,account_currency,account_delta,evidence)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`,
  [id,account,execution,position,chartId,ruleId,kind,rollover,accountCurrency,fx.account.amount,
    {...fx,input,customerLiability,customerClearing,brokerIncome,brokerClearing,brokerFunctional}]);
  if (!inserted) return undefined;
  const credit=!fx.raw.startsWith("-");
  for (const [leg,book,conversion,debit,credited] of [
    ["account","customer",fx.account,customerClearing,customerLiability],
    ["original","broker",fx.original,brokerIncome,brokerClearing],
    ["functional","broker",fx.functional,brokerFunctional,brokerClearing],
  ] as const) {
    await client.query(`INSERT INTO vexel.charge_journals (charge_id,leg,book,currency,debit,credit,amount)
      SELECT $1,$2,$3,$4,CASE WHEN $8 THEN $5 ELSE $6 END,CASE WHEN $8 THEN $6 ELSE $5 END,
        abs($7::numeric) WHERE $7::numeric<>0`,[id,leg,book,conversion.to,debit,credited,conversion.amount,credit]);
  }
  return id;
}

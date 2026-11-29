import type { PoolClient } from "pg";

type Terms = Record<string, unknown>;
export type FinanceVersion = { id: string; terms: Terms };
const currencyCode = /^[A-Z]{3}$/;
export function isCurrency(value: unknown): value is string {
  return typeof value==="string" && currencyCode.test(value);
}

export async function financeVersion(client: PoolClient, kind: string, scope: string) {
  return (await client.query<FinanceVersion>(
    "SELECT id,terms FROM vexel.effective_finance_versions WHERE kind=$1 AND scope=$2",[kind,scope])).rows[0];
}

export async function accountConversionPolicy(client:PoolClient,account:string,currency:string) {
  const {rows:[assigned]}=await client.query<{entity:string}>(
    "SELECT entity FROM vexel.accounting_assignments WHERE account_id=$1",[account]);
  return financeVersion(client,"conversion",assigned ? assigned.entity+":"+currency : currency);
}

export async function currencyVersion(client: PoolClient, code: string) {
  const row = await financeVersion(client,"currency",code);
  const precision = row?.terms.accountingPrecision;
  const minor = row?.terms.minorUnits;
  const display = row?.terms.currencyPrecision;
  if (typeof precision!=="number" || !Number.isInteger(precision) || precision<0 || precision>12
    || typeof display!=="number" || !Number.isInteger(display) || display<0 || display>12
    || typeof minor!=="number" || !Number.isInteger(minor) || minor<0 || minor>precision
    || !["half_even","half_away_from_zero"].includes(String(row?.terms.rounding))) return undefined;
  return { id:row.id, precision, currencyPrecision:display, minorUnits:minor, rounding:String(row.terms.rounding) };
}

function ratio(value: string): [bigint,bigint] {
  if (!/^-?\d{1,36}(?:\.\d{1,40})?$/.test(value)) throw new Error("FX operand outside decimal envelope");
  const [whole,fraction=""] = value.split(".");
  return [BigInt(whole+fraction),10n**BigInt(fraction.length)];
}

export function roundedConversion(value: string, factors: { rate: string; inverse: boolean }[], precision: number, mode: string) {
  let [numerator,denominator] = ratio(value);
  for (const factor of factors) {
    const [n,d] = ratio(factor.rate);
    if (n<=0n) throw new Error("Conversion rate must be positive");
    numerator *= factor.inverse ? d : n;
    denominator *= factor.inverse ? n : d;
  }
  const multiplier = 10n**BigInt(precision);
  const scaled = (numerator<0n ? -numerator : numerator)*multiplier;
  const remainder = scaled%denominator;
  let minor = scaled/denominator;
  if (remainder*2n>denominator || (remainder*2n===denominator && (mode==="half_away_from_zero" || minor%2n!==0n))) minor++;
  const magnitude = minor.toString().padStart(precision+1,"0");
  const formatted = precision ? magnitude.slice(0,-precision)+"."+magnitude.slice(-precision) : magnitude;
  if (numerator<0n) minor=-minor;
  return {
    amount: minor<0n ? "-"+formatted : formatted, numerator:numerator.toString(),denominator:denominator.toString(),
    residualNumerator:(numerator*multiplier-minor*denominator).toString(),residualDenominator:(denominator*multiplier).toString(),
  };
}

interface Observation {
  id: string; entitlement_id: string; provider: string; base: string; quote: string; bid: string; ask: string;
}

export async function convert(client: PoolClient, policy: FinanceVersion, from: string, to: string, value: string, at: Date) {
  const currency = await currencyVersion(client,to);
  if (!currency) return undefined;
  const factors: { observationId: string; entitlementId: string; provider: string; side: "bid" | "ask"; rate: string; inverse: boolean }[] = [];
  const terms = policy.terms;
  if (from!==to) {
    const closed = terms.closedWindows;
    if (closed!==undefined) {
      if (!Array.isArray(closed)) return undefined;
      for (const window of closed) {
        if (!Array.isArray(window) || window.length!==2 || !window.every(value=>
          typeof value==="string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)))) return undefined;
        const [from,to] = window.map(value=>Date.parse(value));
        if (from>=to || (at.getTime()>=from && at.getTime()<to)) return undefined;
      }
    }
    const providers = terms.providers;
    const maxAge = terms.maxAgeMs;
    if (!Array.isArray(providers) || !providers.length || !providers.every(p=>typeof p==="string")
      || typeof maxAge!=="number" || !Number.isInteger(maxAge) || maxAge<=0 || maxAge>2147483647
      || terms.sideMethod!=="liquidation" || !["closed","fresh_only"].includes(String(terms.weekend))
      || (terms.weekend==="closed" && [0,6].includes(at.getUTCDay()))) return undefined;
    const { rows } = await client.query<Observation>(`SELECT DISTINCT ON (r.provider,r.base,r.quote)
      r.id,r.entitlement_id,r.provider,r.base,r.quote,r.bid::text,r.ask::text
      FROM vexel.fx_observations r JOIN vexel.effective_finance_versions e ON e.id=r.entitlement_id
      WHERE e.kind='entitlement' AND e.terms->>'provider'=r.provider AND e.terms->>'permission'='accounting_fx'
        AND r.quality='verified' AND r.provider=ANY($1::text[])
        AND r.base=ANY($4::text[]) AND r.quote=ANY($4::text[])
        AND r.effective_at<=$2 AND r.received_at<=$2 AND r.observed_at<=$2
        AND r.observed_at>$2::timestamptz-$3::integer*interval '1 millisecond'
      ORDER BY r.provider,r.base,r.quote,r.effective_at DESC,r.observed_at DESC,r.id DESC`,
    [providers,at,maxAge,[from,to,...(isCurrency(terms.via) ? [terms.via] : [])]]);
    const debit = value.startsWith("-");
    function leg(base: string, quote: string) {
      for (const provider of providers as string[]) {
        const candidates = rows.filter(row=>row.provider===provider);
        const row = candidates.find(row=>row.base===base && row.quote===quote) ??
          candidates.find(row=>row.base===quote && row.quote===base);
        if (!row) continue;
        const inverse = row.base!==base;
        const side = debit===inverse ? "bid" : "ask";
        return { observationId:row.id,entitlementId:row.entitlement_id,provider:row.provider,side,rate:row[side],inverse } as const;
      }
    }
    const direct = leg(from,to);
    if (direct) factors.push(direct);
    else if (isCurrency(terms.via) && terms.via!==from && terms.via!==to) {
      const first=leg(from,terms.via), second=leg(terms.via,to);
      if (!first || !second) return undefined;
      factors.push(first,second);
    } else return undefined;
  }
  return { ...roundedConversion(value,factors,currency.precision,currency.rounding),
    policyId:policy.id,currencyVersionId:currency.id,precision:currency.precision,rounding:currency.rounding,
    from,to,input:value,at:at.toISOString(),factors };
}

type Conversion = NonNullable<Awaited<ReturnType<typeof convert>>>;
export interface FxSettlement {
  policyId: string;
  raw: string;
  original: Conversion;
  account: Conversion;
  functional: Conversion;
  chart: { profit: string; rounding: string; clearing: string; functional: string };
}

export async function settlement(client: PoolClient, policy: FinanceVersion, profit: string, account: string, raw: string, at: Date) {
  const { functionalCurrency,profitCode,clearingCode,functionalCode,roundingCode } = policy.terms;
  const codes = [profitCode,clearingCode,functionalCode,roundingCode];
  if (!isCurrency(functionalCurrency) || new Set(codes).size!==codes.length ||
    !codes.every(code=>typeof code==="string" && /^[a-z_]{1,100}$/.test(code) && code!=="virtual_liability")) return undefined;
  const original = await convert(client,policy,profit,profit,raw,at);
  if (!original) return undefined;
  const converted = await convert(client,policy,profit,account,original.amount,at);
  const functional = await convert(client,policy,profit,functionalCurrency,original.amount,at);
  if (!converted || !functional) return undefined;
  return { policyId:policy.id,raw,original,account:converted,functional,chart:{
    profit:String(profitCode),clearing:String(clearingCode),functional:String(functionalCode),rounding:String(roundingCode),
  } } satisfies FxSettlement;
}

export async function postFx(client: PoolClient, execution: string, settlement: FxSettlement) {
  const { original, account, functional } = settlement;
  await client.query(`INSERT INTO vexel.fx_settlements (execution_id,policy_id,account_currency,profit_currency,functional_currency,
    raw_profit,original_profit,account_profit,functional_profit,evidence) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
  [execution,settlement.policyId,account.to,original.to,functional.to,settlement.raw,original.amount,account.amount,functional.amount,settlement]);
  await postFxLegs(client,execution,settlement,false);
}

export async function postFxLegs(client: PoolClient, id: string, settlement: FxSettlement, correction: boolean) {
  const { original, account, functional, chart } = settlement;
  const target = correction
    ? "vexel.fx_correction_journals (correction_id,leg,book,currency,debit,credit,amount,phase)"
    : "vexel.fx_journals (execution_id,leg,book,currency,debit,credit,amount)";
  for (const [leg,book,conversion,debit,credit] of [
    ["account","customer",account,chart.clearing,"virtual_liability"],
    ["original","broker",original,chart.profit,chart.clearing],
    ["functional","broker",functional,chart.clearing,chart.functional],
  ] as const) {
    await client.query(`INSERT INTO ${target}
      SELECT $1,$2,$3,$4,CASE WHEN $7::numeric>0 THEN $5 ELSE $6 END,
      CASE WHEN $7::numeric>0 THEN $6 ELSE $5 END,abs($7::numeric)${correction ? ",'replacement'" : ""} WHERE $7::numeric<>0`,
    [id,leg,book,conversion.to,debit,credit,conversion.amount]);
  }
}

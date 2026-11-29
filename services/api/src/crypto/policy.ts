import { BadRequestException, ConflictException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { accountConversionPolicy, convert, currencyVersion, financeVersion, isCurrency, roundedConversion } from "../fx";
import { EvmNodeSet, evmAddress, hashPattern, type ChainPolicy } from "./evm";

export const unitsPattern=/^[1-9][0-9]{0,77}$/;
export const networkPattern=/^[a-z][a-z0-9-]{1,39}$/;
export const decimalRate=/^(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,18})?$/;
export type AssetPolicy={id:string; network:string; symbol:string; contract:string|null; decimals:number; minimum:string; withdrawalMaximum?:string};

export function transactionLink(base:unknown,hash:unknown) {
  if (typeof base!=="string" || typeof hash!=="string" || !hashPattern.test(hash)) return undefined;
  try {
    const url=new URL(base);
    if (url.protocol!=="https:" || url.username || url.password || url.search || url.hash) return undefined;
    url.pathname=url.pathname.replace(/\/$/,"")+"/tx/"+hash;
    return url.href;
  } catch { return undefined; }
}

export async function assetPolicy(client:PoolClient,id:string):Promise<AssetPolicy> {
  const {rows:[row]}=await client.query(`SELECT id,scope,terms FROM vexel.effective_finance_versions
    WHERE kind='crypto_asset' AND id=$1`,[id]);
  if (!row) throw new ConflictException("Asset version is unavailable");
  const {network,symbol,contract,decimals,minimum,withdrawalMaximum}=row.terms;
  if (typeof network!=="string" || !networkPattern.test(network) || typeof symbol!=="string" || !/^[A-Z0-9]{2,15}$/.test(symbol)
    || !(contract===null || (typeof contract==="string" && /^0x[0-9a-f]{40}$/.test(contract) && evmAddress(contract)===contract))
    || !Number.isInteger(decimals) || decimals<0 || decimals>18 || typeof minimum!=="string" || !unitsPattern.test(minimum)
    || (withdrawalMaximum!==undefined && (typeof withdrawalMaximum!=="string" || !unitsPattern.test(withdrawalMaximum)))
    || row.scope!==network+":"+(contract ?? "native")) throw new ConflictException("Asset policy is incomplete");
  return {id,network,symbol,contract,decimals,minimum,withdrawalMaximum};
}

export function validateChain(network:string,terms:Record<string,unknown>):ChainPolicy {
  if (!networkPattern.test(network) || terms.family!=="evm" || terms.environment!=="local_test"
    || !["1337","31337"].includes(String(terms.chainId)) || typeof terms.genesisHash!=="string" || !hashPattern.test(terms.genesisHash)
    || typeof terms.confirmations!=="number" || !Number.isInteger(terms.confirmations) || terms.confirmations<1 || terms.confirmations>1000
    || typeof terms.minimumNodes!=="number" || !Number.isInteger(terms.minimumNodes) || terms.minimumNodes<1 || terms.minimumNodes>5) {
    throw new ConflictException("Network is unavailable in this environment");
  }
  return {network,chainId:String(terms.chainId),genesisHash:terms.genesisHash,
    confirmations:terms.confirmations,minimumNodes:terms.minimumNodes};
}

export async function chainPolicy(client:PoolClient,network:string) {
  const version=await financeVersion(client,"crypto_network",network);
  if (!version) throw new ConflictException("Network is unavailable");
  const policy=validateChain(network,version.terms);
  let urls:unknown;
  try { urls=JSON.parse(process.env.CRYPTO_RPC_ENDPOINTS ?? "{}")[network]; }
  catch { throw new ConflictException("Node configuration is unavailable"); }
  if (!Array.isArray(urls) || !urls.every(url=>typeof url==="string")) throw new ConflictException("Node configuration is unavailable");
  try { return {id:version.id,terms:version.terms,policy,adapter:new EvmNodeSet(policy,urls)}; }
  catch { throw new ConflictException("Approved node quorum is unavailable"); }
}

export async function valueAsset(client:PoolClient,asset:AssetPolicy,account:string,currency:string,atomic:string) {
  if (!unitsPattern.test(atomic) || BigInt(atomic)>=2n**256n) throw new BadRequestException("Invalid asset quantity");
  const authorization=await financeVersion(client,"crypto_valuation",asset.id+":"+currency);
  const registry=await currencyVersion(client,currency);
  const fx=await accountConversionPolicy(client,account,currency);
  const terms=authorization?.terms;
  if (!authorization || !registry || !fx || !terms || terms.environment!=="local_test" || !isCurrency(fx.terms.functionalCurrency)
    || typeof terms.rate!=="string" || !decimalRate.test(terms.rate) || !/[1-9]/.test(terms.rate)
    || typeof terms.sourceReference!=="string" || !terms.sourceReference.trim()) {
    throw new ConflictException("Approved crypto valuation is unavailable");
  }
  const {rows:[raw]}=await client.query<{quantity:string;at:Date}>(`SELECT trim_scale($1::numeric*('1e-'||$2::text)::numeric)::text AS quantity,
    clock_timestamp() AS at`,[atomic,asset.decimals]);
  const rounded=roundedConversion(raw.quantity,[{rate:terms.rate,inverse:false}],registry.precision,registry.rounding);
  if (!/[1-9]/.test(rounded.amount) || !/^\d{1,16}(?:\.\d{1,12})?$/.test(rounded.amount)
    || (rounded.amount.split(".")[1] ?? "").replace(/0+$/,"").length>registry.minorUnits) {
    throw new ConflictException("Converted quantity cannot settle in account currency");
  }
  const functional=await convert(client,fx,currency,fx.terms.functionalCurrency,rounded.amount,raw.at);
  if (!functional) throw new ConflictException("Functional valuation is unavailable");
  return {id:authorization.id,sourceReference:terms.sourceReference,rate:terms.rate,currencyVersion:registry.id,
    quantity:raw.quantity,amount:rounded.amount,accountCalculation:rounded,functional,at:raw.at.toISOString()};
}

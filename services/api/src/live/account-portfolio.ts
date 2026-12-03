import type { PoolClient } from "pg";
import type { ProductExposureRejection } from "../execution/writer";

type Proposal={instruction?:string|null;instrument:string;specification:string;lots:string;side:string;trigger?:string;limit?:string};

export type PortfolioSnapshot={
  status:string;policyId?:string;currency?:string;gross?:string;net?:string;asOf?:string;
  openMargin?:{initial:string;maintenance:string};totalMargin?:{initial:string;maintenance:string};evidence?:unknown[];
};

export async function portfolioSnapshot(client:PoolClient,account:string,quotes:readonly string[]|null,requested?:Proposal):Promise<PortfolioSnapshot>{
  const {rows:[row]}=await client.query<{portfolio:PortfolioSnapshot}>(`SELECT vexel_live.portfolio_snapshot(
    $1,$2,statement_timestamp(),$3,$4,$5,$6) AS portfolio`,
  [account,quotes,requested?.instruction ?? null,requested?.instrument ?? null,requested?.specification ?? null,
    requested ? (requested.side==="sell" ? "-"+requested.lots : requested.lots) : null]);
  return row.portfolio;
}

export async function productConcentration(client:PoolClient,account:string,quotes:readonly string[],requested?:Proposal) {
  const {rows:[row]}=await client.query<{assessment:(PortfolioSnapshot & {status:"current"|ProductExposureRejection})|null}>(
    `SELECT vexel_live.product_concentration_snapshot(
    $1,$2,statement_timestamp(),$3,$4,$5,$6,$7,$8) AS assessment`,[account,quotes,requested?.instruction ?? null,
    requested?.instrument ?? null,requested?.specification ?? null,
    requested ? (requested.side==="sell" ? "-"+requested.lots : requested.lots) : null,requested?.trigger ?? null,requested?.limit ?? null]);
  return row.assessment;
}

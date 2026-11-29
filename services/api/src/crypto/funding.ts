import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { HDNodeVoidWallet, HDNodeWallet } from "ethers";
import type { PoolClient } from "pg";
import type { ApiContext } from "../context";
import { audit, Database, lockActor } from "../database";
import { PaymentEvidenceService, type VerifiedPayment } from "../entity-accounting";
import { financeVersion } from "../fx";
import { LedgerService } from "../ledger";
import { hashPattern, type ChainTransaction } from "./evm";
import { assetPolicy, chainPolicy, transactionLink, valueAsset, type AssetPolicy } from "./policy";

export const nativeProvider="vexel-native";
export const digest=(scope:string,...parts:string[])=>createHash("sha256").update(JSON.stringify([scope,...parts])).digest("hex");

export async function ownedCash(client:PoolClient,owner:string,account:string,write=false) {
  const {rows:[row]}=await client.query<{entity:string;currency:string}>(`SELECT a.entity,t.currency FROM vexel.accounting_assignments a
    JOIN vexel.trading_accounts t ON t.id=a.account_id JOIN vexel.customers c ON c.id=t.customer_id
    WHERE a.account_id=$1 AND c.user_id=$2 AND a.account_type='cash' AND c.status='eligible' AND t.status='active'
    ${write ? "FOR UPDATE OF t" : ""}`,[account,owner]);
  if (!row) throw new NotFoundException("Eligible entity cash account not found");
  return row;
}

export async function observeTransaction(adapter:{inspect(hash:string):Promise<ChainTransaction|undefined>},hash:string) {
  try { return await adapter.inspect(hash); }
  catch { throw new ServiceUnavailableException("Canonical chain evidence is unavailable"); }
}

@Injectable()
export class CryptoFunding {
  constructor(private readonly db:Database,private readonly payments:PaymentEvidenceService,private readonly ledger:LedgerService) {}

  async catalog(ctx:ApiContext,account:string) {
    return this.db.transaction(async client=>{
      await ownedCash(client,ctx.actor.id,account);
      const {rows}=await client.query<{id:string}>(`SELECT id FROM vexel.effective_finance_versions WHERE kind='crypto_asset' ORDER BY scope LIMIT 100`);
      const assets:AssetPolicy[]=[];
      for (const {id} of rows) {
        try {
          const asset=await assetPolicy(client,id);
          await chainPolicy(client,asset.network);
          assets.push(asset);
        } catch (error) { if (!(error instanceof ConflictException)) throw error; }
      }
      return {mode:"local_test",assets};
    });
  }

  async address(ctx:ApiContext,account:string,assetId:string) {
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const assigned=await ownedCash(client,ctx.actor.id,account,true);
      const asset=await assetPolicy(client,assetId);
      const chain=await chainPolicy(client,asset.network);
      if (!await chain.adapter.block("0x0").catch(()=>undefined)) throw new ServiceUnavailableException("Approved chain identity is unavailable");
      const wallet=await financeVersion(client,"crypto_wallet",assigned.entity+":"+asset.network);
      const publicKey=wallet?.terms.xpub;
      if (!wallet || typeof publicKey!=="string" || !publicKey.startsWith("xpub")) throw new ConflictException("Deposit wallet is unavailable");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74131401))",[wallet.id]);
      const {rows:[previous]}=await client.query(`SELECT id,address FROM vexel.crypto_addresses
        WHERE account_id=$1 AND wallet_version=$2`,[account,wallet.id]);
      const details={mode:"local_test",asset,confirmations:chain.policy.confirmations};
      if (previous) return {...details,...previous};
      const {rows:[next]}=await client.query<{i:number}>("SELECT coalesce(max(derivation_index),-1)+1 AS i FROM vexel.crypto_addresses WHERE wallet_version=$1",[wallet.id]);
      let address:string;
      try {
        const branch=HDNodeWallet.fromExtendedKey(publicKey);
        if (!(branch instanceof HDNodeVoidWallet)) throw new Error("Public branch required");
        address=branch.deriveChild(next.i).address.toLowerCase();
      } catch { throw new ConflictException("Public derivation branch is unavailable"); }
      const id=randomUUID();
      await client.query("INSERT INTO vexel.crypto_addresses (id,account_id,network,wallet_version,address,derivation_index) VALUES ($1,$2,$3,$4,$5,$6)",
        [id,account,asset.network,wallet.id,address,next.i]);
      await audit(client,ctx.actor.id,"crypto.address_issued","crypto_address",id,ctx.correlation,{account,network:asset.network,walletVersion:wallet.id});
      return {...details,id,address};
    });
  }

  async detect(ctx:ApiContext,account:string,assetId:string,hash:string,scanned?:ChainTransaction) {
    if (!hashPattern.test(hash)) throw new BadRequestException("Invalid transaction hash");
    const byIndexer=Boolean(scanned && ctx.actor.role==="operations");
    if (scanned && (!byIndexer || scanned.hash!==hash)) throw new BadRequestException("Invalid indexer evidence");
    const {asset,chain}=await this.db.transaction(async client=>{
      if (!byIndexer) await ownedCash(client,ctx.actor.id,account);
      const asset=await assetPolicy(client,assetId);
      return {asset,chain:await chainPolicy(client,asset.network)};
    });
    const transaction=scanned ?? await observeTransaction(chain.adapter,hash);
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      if (!byIndexer) await ownedCash(client,ctx.actor.id,account,true);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74131402))",[asset.network+":"+hash]);
      const {rows:previous}=await client.query(`SELECT d.id,d.transfer_index,a.address FROM vexel.crypto_deposits d JOIN vexel.crypto_addresses a ON a.id=d.address_id
        WHERE a.account_id=$1 AND d.asset_version=$2 AND d.tx_hash=$3`,[account,asset.id,hash]);
      if (!transaction) {
        for (const row of previous) await this.alert(client,row.id,"confirmed_transfer_unavailable");
        return {mode:"local_test",deposits:[]};
      }
      const {rows:addresses}=await client.query<{id:string;address:string}>(
        "SELECT id,address FROM vexel.crypto_addresses WHERE account_id=$1 AND network=$2",[account,asset.network]);
      const deposits=[];
      for (const transfer of transaction.transfers) {
        const target=addresses.find(row=>row.address===transfer.destination);
        if (!target || transfer.contract!==asset.contract) continue;
        const {rows:[created]}=await client.query(`INSERT INTO vexel.crypto_deposits
          (id,network,network_version,asset_version,address_id,tx_hash,transfer_index,atomic_units)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (network,tx_hash,transfer_index) DO NOTHING RETURNING id`,
        [randomUUID(),asset.network,chain.id,asset.id,target.id,hash,transfer.index,transfer.units]);
        const {rows:[stored]}=await client.query(`SELECT id,atomic_units::text,address_id,asset_version,network_version FROM vexel.crypto_deposits
          WHERE network=$1 AND tx_hash=$2 AND transfer_index=$3`,[asset.network,hash,transfer.index]);
        if (stored.address_id!==target.id || stored.asset_version!==asset.id || stored.atomic_units!==transfer.units || stored.network_version!==chain.id) {
          if (previous.some(row=>row.id===stored.id)) await this.alert(client,stored.id,"canonical_block_changed");
          continue;
        }
        const {rows:[latest]}=await client.query(`SELECT id,block_hash,confirmations FROM vexel.crypto_deposit_observations
          WHERE deposit_id=$1 ORDER BY id DESC LIMIT 1`,[stored.id]);
        if (latest && latest.block_hash!==transaction.blockHash) await this.alert(client,stored.id,"canonical_block_changed");
        if (!latest || latest.block_hash!==transaction.blockHash || latest.confirmations!==transaction.confirmations) {
          await client.query(`INSERT INTO vexel.crypto_deposit_observations (deposit_id,block_hash,block_height,confirmations)
            VALUES ($1,$2,$3,$4)`,[stored.id,transaction.blockHash,transaction.height,transaction.confirmations]);
        }
        if (created) await audit(client,ctx.actor.id,"crypto.deposit_detected","crypto_deposit",stored.id,ctx.correlation,{hash,index:transfer.index});
        deposits.push({id:stored.id,index:transfer.index,units:transfer.units,confirmations:transaction.confirmations,
          status:BigInt(transfer.units)<BigInt(asset.minimum) ? "below_minimum" :
            transaction.confirmations<chain.policy.confirmations ? "confirming" : "detected"});
      }
      return {mode:"local_test",deposits};
    });
  }

  async scan(ctx:ApiContext,network:string,height:string) {
    if (ctx.actor.role!=="operations") throw new NotFoundException("Indexer is unavailable");
    const {chain,assets}=await this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const chain=await chainPolicy(client,network);
      const {rows}=await client.query<{id:string}>(`SELECT id FROM vexel.effective_finance_versions
        WHERE kind='crypto_asset' AND terms->>'network'=$1 ORDER BY scope LIMIT 100`,[network]);
      const assets=[];
      for (const {id} of rows) assets.push(await assetPolicy(client,id));
      return {chain,assets};
    });
    const tag="0x"+BigInt(height).toString(16);
    const block=await chain.adapter.block(tag).catch(()=>undefined);
    if (!block) throw new ServiceUnavailableException("Canonical block unavailable");
    let observed=0;
    for (const hash of block.transactions) {
      const tx=await observeTransaction(chain.adapter,hash);
      if (!tx || tx.blockHash!==block.hash) continue;
      const {rows:owners}=await this.db.pool.query<{account_id:string;address:string}>(
        "SELECT account_id,address FROM vexel.crypto_addresses WHERE network=$1 AND address=ANY($2::text[])",
        [network,tx.transfers.map(transfer=>transfer.destination)]);
      for (const {account_id,address} of owners) {
        for (const asset of assets) {
          if (!tx.transfers.some(t=>t.destination===address && t.contract===asset.contract)) continue;
          observed+=(await this.detect(ctx,account_id,asset.id,hash,tx)).deposits.length;
        }
      }
    }
    await this.db.transaction(async client=>{
      await client.query(`INSERT INTO vexel.crypto_chain_alerts (deposit_id,reason)
        SELECT DISTINCT d.id,'canonical_block_changed' FROM vexel.crypto_deposits d
        JOIN vexel.crypto_deposit_observations o ON o.deposit_id=d.id
        WHERE d.network=$1 AND o.block_height=$2 AND o.block_hash<>$3 ON CONFLICT DO NOTHING`,[network,height,block.hash]);
      await client.query("INSERT INTO vexel.crypto_block_scans (network,height,block_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [network,height,block.hash]);
    });
    return {mode:"local_test",network,height,hash:block.hash,observed};
  }

  private async alert(client:PoolClient,id:string,reason:string) {
    await client.query("INSERT INTO vexel.crypto_chain_alerts (deposit_id,reason) VALUES ($1,$2) ON CONFLICT DO NOTHING",[id,reason]);
  }

  async credit(ctx:ApiContext,account:string,deposit:string) {
    const pending=await this.db.transaction(async client=>{
      const assigned=await ownedCash(client,ctx.actor.id,account);
      const {rows:[row]}=await client.query(`SELECT d.*,d.atomic_units::text,a.address
        FROM vexel.crypto_deposits d JOIN vexel.crypto_addresses a ON a.id=d.address_id
        WHERE d.id=$1 AND a.account_id=$2`,[deposit,account]);
      if (!row) throw new NotFoundException("Deposit not found");
      const asset=await assetPolicy(client,row.asset_version);
      const chain=await chainPolicy(client,row.network);
      if (chain.id!==row.network_version) throw new ConflictException("Network authority changed");
      return {row,asset,chain,currency:assigned.currency};
    });
    await this.detect(ctx,account,pending.asset.id,pending.row.tx_hash);
    const transaction=await observeTransaction(pending.chain.adapter,pending.row.tx_hash);
    const match=transaction?.transfers.find(t=>t.index===pending.row.transfer_index && t.destination===pending.row.address
      && t.contract===pending.asset.contract && t.units===pending.row.atomic_units);
    if (!transaction || !match || transaction.confirmations<pending.chain.policy.confirmations
      || BigInt(match.units)<BigInt(pending.asset.minimum)) throw new ConflictException("Deposit is not final or below the approved minimum");

    const prepared=await this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      await ownedCash(client,ctx.actor.id,account,true);
      const {rows:[observation]}=await client.query(`SELECT id,block_hash FROM vexel.crypto_deposit_observations
        WHERE deposit_id=$1 ORDER BY id DESC LIMIT 1`,[deposit]);
      if (observation?.block_hash!==transaction.blockHash || (await client.query(
        "SELECT 1 FROM vexel.crypto_chain_alerts WHERE deposit_id=$1",[deposit])).rowCount) {
        throw new ConflictException("Deposit is quarantined pending chain review");
      }
      const reference=pending.asset.network+":"+pending.row.tx_hash+":"+String(match.index);
      const {rows:[existing]}=await client.query(`SELECT id,amount::text,evidence FROM vexel.payment_evidence
        WHERE provider=$1 AND provider_transaction=$2`,[nativeProvider,reference]);
      if (existing && (existing.evidence.depositId!==deposit || existing.evidence.blockHash!==transaction.blockHash)) {
        throw new ConflictException("Existing settlement evidence conflicts");
      }
      if (existing) return {paymentId:existing.id,amount:existing.amount};
      const valuation=await valueAsset(client,pending.asset,account,pending.currency,match.units);
      const proof:VerifiedPayment={transaction:reference,account,currency:pending.currency,direction:"deposit",
        amount:valuation.amount,network:pending.asset.network,blockchainTransaction:pending.row.tx_hash,
        evidence:{depositId:deposit,observationId:observation.id,blockHash:transaction.blockHash,assetVersion:pending.asset.id,
          networkVersion:pending.chain.id,transferIndex:match.index,atomicUnits:match.units,addressId:pending.row.address_id,valuation}};
      const paymentId=await this.payments.record(client,nativeProvider,proof);
      await client.query(`INSERT INTO vexel.crypto_deposit_credits (deposit_id,payment_id,observation_id,valuation_version)
        VALUES ($1,$2,$3,$4)`,[deposit,paymentId,observation.id,valuation.id]);
      return {paymentId,amount:proof.amount};
    });
    return this.ledger.post(ctx,digest("native_deposit",deposit),{kind:"deposit",destinationId:account,
      currency:pending.currency,amount:prepared.amount,paymentId:prepared.paymentId});
  }

  async history(ctx:ApiContext,account:string) {
    return this.db.transaction(async client=>{
      await ownedCash(client,ctx.actor.id,account);
      const {rows}=await client.query(`SELECT d.id,d.network,d.tx_hash AS hash,d.transfer_index AS "transferIndex",
        d.atomic_units::text AS units,d.asset_version AS "assetVersion",
        coalesce(o.confirmations,0) AS confirmations,
        CASE WHEN EXISTS (SELECT 1 FROM vexel.crypto_chain_alerts e WHERE e.deposit_id=d.id) THEN 'review'
          WHEN c.operation_id IS NOT NULL THEN 'credited'
          WHEN d.atomic_units<(v.terms->>'minimum')::numeric THEN 'below_minimum'
          WHEN coalesce(o.confirmations,0)<(n.terms->>'confirmations')::integer THEN 'confirming'
          ELSE 'detected' END AS status,
        c.operation_id AS "operationId",n.terms->>'explorerBase' AS explorer
        FROM vexel.crypto_deposits d JOIN vexel.crypto_addresses a ON a.id=d.address_id
        JOIN vexel.finance_versions v ON v.id=d.asset_version JOIN vexel.finance_versions n ON n.id=d.network_version
        LEFT JOIN LATERAL (SELECT confirmations FROM vexel.crypto_deposit_observations WHERE deposit_id=d.id ORDER BY id DESC LIMIT 1) o ON true
        LEFT JOIN vexel.crypto_deposit_credits x ON x.deposit_id=d.id LEFT JOIN vexel.payment_consumptions c ON c.payment_id=x.payment_id
        WHERE a.account_id=$1 ORDER BY d.detected_at DESC,d.id DESC LIMIT 100`,[account]);
      return {mode:"local_test",deposits:rows.map(({explorer,...row})=>({...row,explorerUrl:transactionLink(explorer,row.hash)}))};
    });
  }
}

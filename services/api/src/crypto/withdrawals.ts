import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { Interface, Transaction } from "ethers";
import type { PoolClient } from "pg";
import type { ApiContext } from "../context";
import { audit, Database, lockActor } from "../database";
import { PaymentEvidenceService, type VerifiedPayment } from "../entity-accounting";
import { financeVersion } from "../fx";
import { requireWithdrawalIdentity } from "../manual-identity";
import { LedgerService } from "../ledger";
import { evmAddress, type SigningBoundary } from "./evm";
import { assetPolicy, chainPolicy, transactionLink, unitsPattern, valueAsset } from "./policy";
import { digest, nativeProvider, observeTransaction, ownedCash } from "./funding";

const tokenInterface=new Interface(["function transfer(address to,uint256 amount)"]);
const keyPattern=/^[A-Za-z0-9_-]{16,100}$/;

async function requirePayouts(client:PoolClient,networkVersion:string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74131405))",[networkVersion]);
  if ((await client.query("SELECT 1 FROM vexel.crypto_withdrawal_pauses WHERE network_version=$1",[networkVersion])).rowCount) {
    throw new ConflictException("Network withdrawals are paused");
  }
}

@Injectable()
export class CryptoWithdrawals {
  constructor(private readonly db:Database,private readonly payments:PaymentEvidenceService,private readonly ledger:LedgerService) {}

  create(ctx:ApiContext,account:string,key:string|undefined,input:{assetId:string;destination:string;units:string}) {
    if (!key || !keyPattern.test(key) || !unitsPattern.test(input.units)) throw new BadRequestException("Valid request key and atomic quantity are required");
    let destination:string;
    try { destination=evmAddress(input.destination); }
    catch { throw new BadRequestException("Invalid destination for this network"); }
    const fingerprint=digest("native_withdrawal",account,input.assetId,destination,input.units);
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const assigned=await ownedCash(client,ctx.actor.id,account,true);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74131403))",[ctx.actor.id+":"+key]);
      const {rows:[previous]}=await client.query(`SELECT id,fingerprint FROM vexel.crypto_withdrawals
        WHERE actor_id=$1 AND request_key=$2`,[ctx.actor.id,key]);
      if (previous) {
        if (previous.fingerprint!==fingerprint) throw new ConflictException("Withdrawal request key conflicts");
        return {id:previous.id,status:"pending_approval",mode:"local_test"};
      }
      await requireWithdrawalIdentity(client,ctx.actor.id);
      const asset=await assetPolicy(client,input.assetId);
      const chain=await chainPolicy(client,asset.network);
      await requirePayouts(client,chain.id);
      const wallet=await financeVersion(client,"crypto_wallet",assigned.entity+":"+asset.network);
      const maximum=asset.withdrawalMaximum;
      if (chain.terms.withdrawalEnabled!==true || !maximum
        || BigInt(input.units)>BigInt(maximum) || !wallet?.terms.payoutAddress) throw new ConflictException("Withdrawal policy is unavailable or limit exceeded");
      if ((await client.query("SELECT 1 FROM vexel.crypto_addresses WHERE network=$1 AND address=$2",[asset.network,destination])).rowCount) {
        throw new ConflictException("Use an internal transfer for Vexel-controlled deposit addresses");
      }
      const valuation=await valueAsset(client,asset,account,assigned.currency,input.units);
      const {rows:[funds]}=await client.query(`SELECT b.balance-coalesce(r.reserved,0)>=$2::numeric AS available
        FROM vexel.effective_account_balances b LEFT JOIN vexel.crypto_reserved_balances r USING(account_id)
        WHERE b.account_id=$1`,[account,valuation.amount]);
      if (!funds?.available) throw new ConflictException("Insufficient available balance");
      const id=randomUUID();
      await client.query(`INSERT INTO vexel.crypto_withdrawals (id,account_id,actor_id,request_key,network,network_version,asset_version,
        valuation_version,destination,atomic_units,currency,reserved_amount,fingerprint,valuation)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [id,account,ctx.actor.id,key,asset.network,chain.id,asset.id,valuation.id,destination,input.units,assigned.currency,valuation.amount,fingerprint,valuation]);
      await audit(client,ctx.actor.id,"crypto.withdrawal_requested","crypto_withdrawal",id,ctx.correlation,{account,assetVersion:asset.id});
      return {id,status:"pending_approval",mode:"local_test"};
    });
  }

  decide(ctx:ApiContext,id:string,decision:"approved"|"rejected",reviewId?:string) {
    if (ctx.actor.role!=="operations") throw new NotFoundException("Withdrawal unavailable");
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const {rows:[request]}=await client.query("SELECT actor_id FROM vexel.crypto_withdrawals WHERE id=$1 FOR UPDATE",[id]);
      if (!request) throw new NotFoundException("Withdrawal not found");
      if (request.actor_id===ctx.actor.id) throw new ConflictException("Requester cannot approve a withdrawal");
      if (decision==="approved") await requireWithdrawalIdentity(client,request.actor_id,ctx.actor.id);
      const {rows:[existing]}=await client.query("SELECT decision,review_id FROM vexel.crypto_withdrawal_decisions WHERE withdrawal_id=$1",[id]);
      if (existing && (existing.decision!==decision || (decision==="approved" && existing.review_id!==reviewId))) throw new ConflictException("Withdrawal already has a decision");
      if (decision==="approved" && (!reviewId || !(await client.query(
        "SELECT 1 FROM vexel.crypto_signing_intents WHERE withdrawal_id=$1 AND review_id=$2",[id,reviewId])).rowCount)) {
        throw new ConflictException("Review and approve the exact transaction first");
      }
      if (!existing) {
        await client.query("INSERT INTO vexel.crypto_withdrawal_decisions (withdrawal_id,actor_id,decision,review_id) VALUES ($1,$2,$3,$4)",[id,ctx.actor.id,decision,decision==="approved" ? reviewId : null]);
        await audit(client,ctx.actor.id,"crypto.withdrawal_"+decision,"crypto_withdrawal",id,ctx.correlation,{reviewId});
      }
      return {id,status:decision,mode:"local_test"};
    });
  }

  // Invoke only from a configured treasury worker with an isolated signing boundary.
  async review(id:string,ctx:ApiContext) {
    const {chain,...review}=await this.prepare(id,ctx,false);
    const transaction=Transaction.from(review.unsigned);
    return {id,network:chain.policy.network,...review,chainId:transaction.chainId.toString(),
      gasLimit:transaction.gasLimit.toString(),gasPrice:transaction.gasPrice?.toString(),
      transactionTo:transaction.to,transactionValue:transaction.value.toString(),transactionData:transaction.data,mode:"local_test"};
  }

  private prepare(id:string,ctx:ApiContext|undefined,requireApproval:boolean) {
    return this.db.transaction(async client=>{
      if (ctx) {
        if (ctx.actor.role!=="operations") throw new NotFoundException("Withdrawal unavailable");
        await lockActor(client,ctx.actor);
      }
      const {rows:[request]}=await client.query(`SELECT w.*,w.atomic_units::text,a.entity,d.decision,d.review_id,d.actor_id AS withdrawal_approver
        FROM vexel.crypto_withdrawals w LEFT JOIN vexel.crypto_withdrawal_decisions d ON d.withdrawal_id=w.id
        JOIN vexel.accounting_assignments a ON a.account_id=w.account_id WHERE w.id=$1 FOR UPDATE OF w`,[id]);
      if (!request || request.decision==="rejected" || (requireApproval && request.decision!=="approved")) {
        throw new ConflictException("Manual withdrawal approval is required");
      }
      await requireWithdrawalIdentity(client,request.actor_id,request.withdrawal_approver ?? undefined);
      const details={customerId:request.actor_id,accountId:request.account_id,assetVersion:request.asset_version,
        destination:request.destination,units:request.atomic_units,withdrawalApprover:request.withdrawal_approver ?? undefined};
      if ((await client.query("SELECT 1 FROM vexel.crypto_withdrawal_failures WHERE withdrawal_id=$1",[id])).rowCount) {
        throw new ConflictException("Withdrawals with a confirmed failure require a new request");
      }
      const chain=await chainPolicy(client,request.network);
      await requirePayouts(client,chain.id);
      const asset=await assetPolicy(client,request.asset_version);
      const wallet=await financeVersion(client,"crypto_wallet",request.entity+":"+request.network);
      if (chain.id!==request.network_version || chain.terms.withdrawalEnabled!==true || !wallet || wallet.terms.feeTreatment!=="broker_pays") {
        throw new ConflictException("Treasury authority is unavailable");
      }
      const {payoutAddress,hotLimitUnits,maxFeeUnits}=wallet.terms;
      if (typeof payoutAddress!=="string" || typeof hotLimitUnits!=="string" || !unitsPattern.test(hotLimitUnits)
        || typeof maxFeeUnits!=="string" || !unitsPattern.test(maxFeeUnits)) throw new ConflictException("Treasury limits are unavailable");
      const from=evmAddress(payoutAddress);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74131404))",[request.network+":"+from]);
      const {rows:[intent]}=await client.query("SELECT * FROM vexel.crypto_signing_intents WHERE withdrawal_id=$1",[id]);
      if (intent) {
        if (intent.wallet_version!==wallet.id || intent.signer!==from) throw new ConflictException("Signing wallet version changed");
        if (!intent.review_id || (requireApproval && intent.review_id!==request.review_id)) {
          throw new ConflictException("Exact manual withdrawal approval is required");
        }
        return {chain,...details,reviewId:intent.review_id,from,nonce:intent.nonce,unsigned:intent.unsigned_transaction,fee:intent.maximum_fee_units};
      }
      if (requireApproval || request.decision) throw new ConflictException("Exact manual withdrawal approval is required");
      const busy=await client.query(`SELECT 1 FROM vexel.crypto_signing_intents i
        LEFT JOIN vexel.crypto_withdrawal_decisions d ON d.withdrawal_id=i.withdrawal_id
        LEFT JOIN vexel.crypto_withdrawal_settlements s ON s.withdrawal_id=i.withdrawal_id
        LEFT JOIN vexel.crypto_withdrawal_failures f ON f.withdrawal_id=i.withdrawal_id
        WHERE i.network=$1 AND i.signer=$2 AND s.withdrawal_id IS NULL AND f.withdrawal_id IS NULL
          AND d.decision IS DISTINCT FROM 'rejected' LIMIT 1`,[request.network,from]);
      if (busy.rowCount) throw new ConflictException("Treasury nonce is already reserved");
      const to=asset.contract ?? request.destination;
      const amount=BigInt(request.atomic_units);
      const value=asset.contract ? 0n : amount;
      const data=asset.contract ? tokenInterface.encodeFunctionData("transfer",[request.destination,amount]) : "0x";
      const estimate=await chain.adapter.estimate(from,to,value,data).catch(()=>undefined);
      if (!estimate) throw new ServiceUnavailableException("Network fee or nonce is unavailable");
      const gas=BigInt(estimate.gas), price=BigInt(estimate.price), balance=BigInt(estimate.balance);
      const fee=gas*price, nonce=BigInt(estimate.nonce);
      if (fee<=0n || fee>BigInt(maxFeeUnits) || balance>BigInt(hotLimitUnits) || value+fee>balance ||
        nonce>BigInt(Number.MAX_SAFE_INTEGER)) throw new ConflictException("Treasury funds, fees, or nonce exceed approved limits");
      const unsigned=Transaction.from({type:0,chainId:BigInt(chain.policy.chainId),nonce:Number(nonce),gasLimit:gas,
        gasPrice:price,to,value,data}).unsignedSerialized;
      const reviewId=randomUUID();
      await client.query(`INSERT INTO vexel.crypto_signing_intents
        (withdrawal_id,wallet_version,network,signer,nonce,unsigned_transaction,maximum_fee_units,review_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id,wallet.id,request.network,from,nonce.toString(),unsigned,fee.toString(),reviewId]);
      return {chain,...details,reviewId,from,nonce:nonce.toString(),unsigned,fee:fee.toString()};
    });
  }

  async process(id:string,signer:SigningBoundary,ctx?:ApiContext) {
    const prepared=await this.prepare(id,ctx,true);
    const raw=await this.db.transaction(async client=>{
      await requireWithdrawalIdentity(client,prepared.customerId,prepared.withdrawalApprover);
      await requirePayouts(client,prepared.chain.id);
      await client.query("SELECT 1 FROM vexel.crypto_signing_intents WHERE withdrawal_id=$1 FOR UPDATE",[id]);
      const {rows:[existing]}=await client.query<{raw_transaction:string}>(
        "SELECT raw_transaction FROM vexel.crypto_withdrawal_signed WHERE withdrawal_id=$1",[id]);
      if (existing) return existing.raw_transaction;
      const bytes=await signer.sign(id,prepared.unsigned);
      let signed:Transaction;
      try { signed=Transaction.from(bytes); }
      catch { throw new ConflictException("Signing service returned invalid evidence"); }
      if (!signed.hash || signed.from?.toLowerCase()!==prepared.from || signed.unsignedSerialized!==prepared.unsigned) {
        throw new ConflictException("Signed transaction differs from approved intent");
      }
      await client.query(`INSERT INTO vexel.crypto_withdrawal_signed (withdrawal_id,network,signer,nonce,tx_hash,raw_transaction)
        VALUES ($1,$2,$3,$4,$5,$6)`,[id,prepared.chain.policy.network,prepared.from,prepared.nonce,signed.hash,bytes]);
      return bytes;
    });
    const hash=await this.db.transaction(async client=>{
      if (ctx) await lockActor(client,ctx.actor);
      await requireWithdrawalIdentity(client,prepared.customerId,prepared.withdrawalApprover);
      await requirePayouts(client,prepared.chain.id);
      const published=await prepared.chain.adapter.broadcast(raw).catch(()=>undefined);
      if (!published) throw new ServiceUnavailableException("Broadcast outcome unknown. Retry the same signed transaction.");
      const accepted=await client.query("INSERT INTO vexel.crypto_withdrawal_broadcasts (withdrawal_id) VALUES ($1) ON CONFLICT DO NOTHING",[id]);
      if (accepted.rowCount && ctx) await audit(client,ctx.actor.id,"crypto.withdrawal_broadcast","crypto_withdrawal",id,ctx.correlation,{hash:published});
      return published;
    });
    return {id,hash,maximumNetworkFeeUnits:prepared.fee,mode:"local_test"};
  }

  async settle(ctx:ApiContext,account:string,id:string) {
    const pending=await this.db.transaction(async client=>{
      await ownedCash(client,ctx.actor.id,account);
      const {rows:[w]}=await client.query(`SELECT w.*,w.atomic_units::text,w.reserved_amount::text,s.signer,s.tx_hash,i.maximum_fee_units::text
        FROM vexel.crypto_withdrawals w JOIN vexel.crypto_withdrawal_signed s ON s.withdrawal_id=w.id
        JOIN vexel.crypto_signing_intents i ON i.withdrawal_id=w.id
        WHERE w.id=$1 AND w.account_id=$2`,[id,account]);
      if (!w) throw new NotFoundException("Signed withdrawal not found");
      const chain=await chainPolicy(client,w.network);
      if (chain.id!==w.network_version) throw new ConflictException("Network authority changed");
      return {w,chain,asset:await assetPolicy(client,w.asset_version)};
    });
    const {w,chain,asset}=pending;
    const tx=await observeTransaction(chain.adapter,w.tx_hash);
    if (!tx) {
      const failure=await chain.adapter.finalFailure(w.tx_hash).catch(()=>null);
      if (failure && BigInt(failure.networkFeeUnits)<=BigInt(w.maximum_fee_units)) {
        return this.db.transaction(async client=>{
          await lockActor(client,ctx.actor);
          await ownedCash(client,ctx.actor.id,account,true);
          if ((await client.query("SELECT 1 FROM vexel.crypto_withdrawal_settlements WHERE withdrawal_id=$1",[id])).rowCount) {
            throw new ConflictException("Withdrawal result changed after settlement evidence was recorded");
          }
          const inserted=await client.query(`INSERT INTO vexel.crypto_withdrawal_failures (withdrawal_id,block_hash,network_fee_units)
            VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[id,failure.blockHash,failure.networkFeeUnits]);
          if (inserted.rowCount) await audit(client,ctx.actor.id,"crypto.withdrawal_failed","crypto_withdrawal",id,ctx.correlation,failure);
          return {id,status:"failed",mode:"local_test"};
        });
      }
    }
    const matches=tx?.transfers.filter(t=>t.contract===asset.contract && t.destination===w.destination && t.units===w.atomic_units);
    if (!tx || tx.sender!==w.signer || tx.confirmations<chain.policy.confirmations || matches?.length!==1
      || BigInt(tx.networkFeeUnits)>BigInt(w.maximum_fee_units)) {
      throw new ConflictException("Exact withdrawal transfer is not final");
    }
    const paymentId=await this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      await ownedCash(client,ctx.actor.id,account,true);
      if ((await client.query("SELECT 1 FROM vexel.crypto_withdrawal_failures WHERE withdrawal_id=$1",[id])).rowCount) {
        throw new ConflictException("Earlier confirmed failure requires chain review");
      }
      const {rows:[prior]}=await client.query("SELECT payment_id,block_hash FROM vexel.crypto_withdrawal_settlements WHERE withdrawal_id=$1",[id]);
      if (prior && prior.block_hash!==tx.blockHash) throw new ConflictException("Withdrawal block changed");
      if (prior) return prior.payment_id;
      const transfer=matches![0];
      const proof:VerifiedPayment={transaction:w.network+":"+w.tx_hash+":"+transfer.index,account,currency:w.currency,direction:"withdrawal",
        amount:w.reserved_amount,network:w.network,blockchainTransaction:w.tx_hash,evidence:{withdrawalId:id,blockHash:tx.blockHash,
          assetVersion:asset.id,networkVersion:w.network_version,transferIndex:transfer.index,atomicUnits:w.atomic_units,
          networkFeeUnits:tx.networkFeeUnits,walletAddress:w.signer,valuation:w.valuation}};
      const payment=await this.payments.record(client,nativeProvider,proof);
      await client.query("INSERT INTO vexel.crypto_withdrawal_settlements (withdrawal_id,payment_id,block_hash) VALUES ($1,$2,$3)",[id,payment,tx.blockHash]);
      return payment;
    });
    return this.ledger.post(ctx,digest("native_withdrawal_settlement",id),{kind:"withdrawal",sourceId:account,
      currency:w.currency,amount:w.reserved_amount,paymentId});
  }

  history(ctx:ApiContext,account:string) {
    return this.db.transaction(async client=>{
      await ownedCash(client,ctx.actor.id,account);
      const {rows}=await client.query(`SELECT w.id,w.network,w.asset_version AS "assetVersion",w.destination,w.atomic_units::text AS units,
        w.reserved_amount::text AS "reservedAmount",s.tx_hash AS hash,i.maximum_fee_units::text AS "maximumNetworkFeeUnits",
        n.terms->>'explorerBase' AS explorer,
        CASE WHEN c.operation_id IS NOT NULL THEN 'settled' WHEN f.withdrawal_id IS NOT NULL THEN 'failed'
          WHEN b.withdrawal_id IS NOT NULL THEN 'broadcast' WHEN s.withdrawal_id IS NOT NULL THEN 'signed'
          ELSE coalesce(d.decision,'pending_approval') END AS status
        FROM vexel.crypto_withdrawals w JOIN vexel.finance_versions n ON n.id=w.network_version
        LEFT JOIN vexel.crypto_withdrawal_decisions d ON d.withdrawal_id=w.id
        LEFT JOIN vexel.crypto_signing_intents i ON i.withdrawal_id=w.id
        LEFT JOIN vexel.crypto_withdrawal_signed s ON s.withdrawal_id=w.id
        LEFT JOIN vexel.crypto_withdrawal_broadcasts b ON b.withdrawal_id=w.id
        LEFT JOIN vexel.crypto_withdrawal_settlements p ON p.withdrawal_id=w.id LEFT JOIN vexel.payment_consumptions c ON c.payment_id=p.payment_id
        LEFT JOIN vexel.crypto_withdrawal_failures f ON f.withdrawal_id=w.id
        WHERE w.account_id=$1 ORDER BY w.created_at DESC,w.id DESC LIMIT 100`,[account]);
      return {mode:"local_test",withdrawals:rows.map(({explorer,...row})=>({...row,explorerUrl:transactionLink(explorer,row.hash)}))};
    });
  }
}

import { Body, Controller, Get, Headers, NotFoundException, Param, ParseUUIDPipe, Post, ServiceUnavailableException } from "@nestjs/common";
import { IsIn, IsOptional, IsString, IsUUID, Length, Matches } from "class-validator";
import { Roles } from "../auth";
import { Context, type ApiContext } from "../context";
import { audit, Database, lockActor } from "../database";
import { evmAddress, hashPattern, LocalSigningBoundary } from "./evm";
import { CryptoFunding } from "./funding";
import { assetPolicy, chainPolicy, networkPattern, unitsPattern } from "./policy";
import { CryptoWithdrawals } from "./withdrawals";

const uuid=new ParseUUIDPipe({version:"4"});
class AssetInput { @IsUUID("4") assetId!:string; }
class DetectInput extends AssetInput { @Matches(hashPattern) hash!:string; }
class WithdrawalInput extends AssetInput {
  @Matches(/^0x[0-9a-fA-F]{40}$/) destination!:string;
  @Matches(unitsPattern) units!:string;
}
class DecisionInput {
  @IsIn(["approved","rejected"]) decision!:"approved"|"rejected";
  @IsOptional() @IsUUID("4") reviewId?:string;
}
class PauseInput { @IsString() @Length(5,300) reason!:string; }
class ScanInput { @Matches(networkPattern) network!:string; @Matches(/^(?:0|[1-9][0-9]{0,17})$/) height!:string; }

@Controller("accounts/:account/crypto")
@Roles("customer")
export class CryptoCustomerController {
  constructor(private readonly funding:CryptoFunding,private readonly withdrawals:CryptoWithdrawals) {}
  @Get("assets") assets(@Context() ctx:ApiContext,@Param("account",uuid) account:string) {
    return this.funding.catalog(ctx,account);
  }
  @Post("address") address(@Context() ctx:ApiContext,@Param("account",uuid) account:string,@Body() input:AssetInput) {
    return this.funding.address(ctx,account,input.assetId);
  }
  @Post("detect") detect(@Context() ctx:ApiContext,@Param("account",uuid) account:string,@Body() input:DetectInput) {
    return this.funding.detect(ctx,account,input.assetId,input.hash);
  }
  @Get("deposits") deposits(@Context() ctx:ApiContext,@Param("account",uuid) account:string) {
    return this.funding.history(ctx,account);
  }
  @Post("deposits/:id/credit") credit(@Context() ctx:ApiContext,@Param("account",uuid) account:string,@Param("id",uuid) id:string) {
    return this.funding.credit(ctx,account,id);
  }
  @Get("withdrawals") list(@Context() ctx:ApiContext,@Param("account",uuid) account:string) {
    return this.withdrawals.history(ctx,account);
  }
  @Post("withdrawals") create(@Context() ctx:ApiContext,@Param("account",uuid) account:string,
    @Headers("idempotency-key") key:string|undefined,@Body() input:WithdrawalInput) {
    return this.withdrawals.create(ctx,account,key,input);
  }
  @Post("withdrawals/:id/settle") settle(@Context() ctx:ApiContext,@Param("account",uuid) account:string,@Param("id",uuid) id:string) {
    return this.withdrawals.settle(ctx,account,id);
  }
}

@Controller("admin/crypto")
@Roles("operations","finance","auditor")
export class CryptoTreasuryController {
  constructor(private readonly db:Database,private readonly withdrawals:CryptoWithdrawals,private readonly funding:CryptoFunding) {}

  @Get("deposits")
  async deposits() {
    const {rows}=await this.db.pool.query(`SELECT d.id,a.account_id,d.network,d.tx_hash,d.transfer_index,d.atomic_units::text,
      coalesce(o.confirmations,0) AS confirmations,(n.terms->>'confirmations')::integer AS required_confirmations,
      c.operation_id,
      CASE WHEN EXISTS (SELECT 1 FROM vexel.crypto_chain_alerts e WHERE e.deposit_id=d.id) THEN 'review'
        WHEN c.operation_id IS NOT NULL THEN 'credited'
        WHEN d.atomic_units<(v.terms->>'minimum')::numeric THEN 'below_minimum'
        WHEN coalesce(o.confirmations,0)<(n.terms->>'confirmations')::integer THEN 'confirming' ELSE 'detected' END AS status
      FROM vexel.crypto_deposits d JOIN vexel.crypto_addresses a ON a.id=d.address_id
      JOIN vexel.finance_versions n ON n.id=d.network_version JOIN vexel.finance_versions v ON v.id=d.asset_version
      LEFT JOIN LATERAL (SELECT confirmations FROM vexel.crypto_deposit_observations WHERE deposit_id=d.id ORDER BY id DESC LIMIT 1) o ON true
      LEFT JOIN vexel.crypto_deposit_credits x ON x.deposit_id=d.id
      LEFT JOIN vexel.payment_consumptions c ON c.payment_id=x.payment_id ORDER BY d.detected_at DESC,d.id DESC LIMIT 100`);
    return {mode:"local_test",deposits:rows};
  }

  @Get("withdrawals")
  async list() {
    const {rows}=await this.db.pool.query(`SELECT w.id,w.network,w.destination,w.currency,w.reserved_amount::text,
      w.atomic_units::text,w.asset_version,w.created_at,s.tx_hash,
      CASE WHEN c.operation_id IS NOT NULL THEN 'settled' WHEN b.withdrawal_id IS NOT NULL THEN 'broadcast'
        WHEN s.withdrawal_id IS NOT NULL THEN 'signed' ELSE coalesce(d.decision,'pending_approval') END AS status
      FROM vexel.crypto_withdrawals w LEFT JOIN vexel.crypto_withdrawal_decisions d ON d.withdrawal_id=w.id
      LEFT JOIN vexel.crypto_withdrawal_signed s ON s.withdrawal_id=w.id LEFT JOIN vexel.crypto_withdrawal_broadcasts b ON b.withdrawal_id=w.id
      LEFT JOIN vexel.crypto_withdrawal_settlements p ON p.withdrawal_id=w.id LEFT JOIN vexel.payment_consumptions c ON c.payment_id=p.payment_id
      ORDER BY w.created_at DESC,w.id DESC LIMIT 100`);
    return {mode:"local_test",withdrawals:rows};
  }

  @Roles("operations")
  @Post("withdrawals/:id/decision")
  decide(@Context() ctx:ApiContext,@Param("id",uuid) id:string,@Body() input:DecisionInput) {
    return this.withdrawals.decide(ctx,id,input.decision,input.reviewId);
  }

  @Roles("operations")
  @Post("withdrawals/:id/review")
  review(@Context() ctx:ApiContext,@Param("id",uuid) id:string) {
    return this.withdrawals.review(id,ctx);
  }

  @Roles("operations")
  @Post("withdrawals/:id/process")
  process(@Context() ctx:ApiContext,@Param("id",uuid) id:string) {
    const endpoint=process.env.CRYPTO_LOCAL_SIGNER_ENDPOINT;
    if (!endpoint) throw new ServiceUnavailableException("Isolated local signer is unavailable");
    let signer:LocalSigningBoundary;
    try { signer=new LocalSigningBoundary(endpoint); }
    catch { throw new ServiceUnavailableException("Isolated local signer is unavailable"); }
    return this.withdrawals.process(id,signer,ctx);
  }

  @Roles("operations")
  @Post("networks/:id/pause")
  pause(@Context() ctx:ApiContext,@Param("id",uuid) id:string,@Body() input:PauseInput) {
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74131405))",[id]);
      const paused=await client.query(`INSERT INTO vexel.crypto_withdrawal_pauses (network_version,actor_id,reason)
        SELECT id,$2,$3 FROM vexel.effective_finance_versions WHERE id=$1 AND kind='crypto_network'
        ON CONFLICT DO NOTHING`,[id,ctx.actor.id,input.reason]);
      if (paused.rowCount) await audit(client,ctx.actor.id,"crypto.withdrawals_paused","finance_version",id,ctx.correlation,{reason:input.reason});
      return {id,changed:Boolean(paused.rowCount),mode:"local_test"};
    });
  }

  @Roles("operations")
  @Post("scan")
  scan(@Context() ctx:ApiContext,@Body() input:ScanInput) {
    return this.funding.scan(ctx,input.network,input.height);
  }

  @Get("inventory")
  async inventory() {
    const {rows}=await this.db.pool.query(`SELECT a.entity,d.network,d.wallet_version,count(*)::int AS "issuedAddresses"
      FROM vexel.crypto_addresses d JOIN vexel.accounting_assignments a ON a.account_id=d.account_id
      GROUP BY a.entity,d.network,d.wallet_version ORDER BY a.entity,d.network LIMIT 100`);
    const alerts=await this.db.pool.query(`SELECT deposit_id AS "depositId",reason,first_observed_at AS "firstObservedAt"
      FROM vexel.crypto_chain_alerts ORDER BY first_observed_at DESC LIMIT 100`);
    const exceptions=await this.db.pool.query("SELECT * FROM vexel.crypto_settlement_exceptions LIMIT 100");
    return {mode:"local_test",wallets:rows,alerts:alerts.rows,exceptions:exceptions.rows};
  }

  @Get("wallets/:wallet/assets/:asset")
  async walletBalance(@Param("wallet",uuid) wallet:string,@Param("asset",uuid) id:string) {
    const {asset,chain,address}=await this.db.transaction(async client=>{
      const asset=await assetPolicy(client,id);
      const {rows:[record]}=await client.query(`SELECT scope,terms FROM vexel.effective_finance_versions WHERE kind='crypto_wallet' AND id=$1`,[wallet]);
      if (!record || !record.scope.endsWith(":"+asset.network) || typeof record.terms.payoutAddress!=="string") {
        throw new NotFoundException("Payout wallet not found for asset");
      }
      return {asset,chain:await chainPolicy(client,asset.network),address:evmAddress(record.terms.payoutAddress)};
    });
    const observed=await chain.adapter.balance(address,asset.contract).catch(()=>undefined);
    if (!observed) throw new ServiceUnavailableException("Independent wallet balance unavailable");
    return {mode:"local_test",assetVersion:asset.id,network:asset.network,address,...observed};
  }
}

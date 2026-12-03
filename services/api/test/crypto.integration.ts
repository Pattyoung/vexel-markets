import "reflect-metadata";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createServer as httpServer } from "node:http";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { AbiCoder, concat, HDNodeWallet, id, JsonRpcProvider, parseEther, Transaction, Wallet } from "ethers";
import { createApp } from "../src/app";
import { hashPassword, staffTotp } from "../src/auth";
import { Database } from "../src/database";
import { migrate } from "../src/migration-runner";
import { CryptoWithdrawals } from "../src/crypto/withdrawals";

jest.setTimeout(90_000);
const executable=process.env.VEXEL_ANVIL_EXECUTABLE;
let app:INestApplication | undefined;
let node:ChildProcess | undefined;
let base:string;
const previousEndpoints=process.env.CRYPTO_RPC_ENDPOINTS;

afterAll(async ()=>{
  await app?.close();
  node?.kill();
  if (previousEndpoints===undefined) delete process.env.CRYPTO_RPC_ENDPOINTS;
  else process.env.CRYPTO_RPC_ENDPOINTS=previousEndpoints;
});

async function port() {
  return new Promise<number>((resolve,reject)=>{
    const server=createServer();
    server.once("error",reject);
    server.listen(0,"127.0.0.1",()=>{
      const address=server.address();
      if (!address || typeof address==="string") { server.close(); reject(new Error("No local port")); return; }
      server.close(error=>error ? reject(error) : resolve(address.port));
    });
  });
}

async function call(path:string,token?:string,body?:unknown,key?:string) {
  const response=await fetch(base+"/v1"+path,{method:body===undefined ? "GET" : "POST",
    headers:{...(token ? {Authorization:"Bearer "+token} : {}),...(key ? {"Idempotency-Key":key} : {}),
      ...(body!==undefined ? {"Content-Type":"application/json"} : {})},
    body:body===undefined ? undefined : JSON.stringify(body)});
  return {status:response.status,body:await response.json()};
}

async function staff(db:Database,role:string) {
  const email=randomUUID()+"@fixture.test",password="native-chain-test-fixture";
  const secret="JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  await db.pool.query("INSERT INTO vexel.users (id,email,display_name,password_hash,role,totp_secret) VALUES ($1,$2,'Fixture staff',$3,$4,$5)",
    [randomUUID(),email,await hashPassword(password),role,secret]);
  const login=await call("/auth/login",undefined,{email,password,otp:staffTotp(secret).generate()});
  expect(login.status).toBe(200);
  return login.body.token as string;
}

async function customer() {
  const email=randomUUID()+"@fixture.test",password="native-crypto-client-fixture";
  expect((await call("/onboarding/registrations",undefined,
    {email,password,displayName:"Crypto fixture",invitation:process.env.DEMO_INVITATION_CODE})).status).toBe(201);
  const login=await call("/auth/login",undefined,{email,password});
  expect(login.status).toBe(200);
  return login.body.token as string;
}

// Local-only mint fixture. Calldata supplies two recipient/amount pairs. Each pair updates recipient storage and emits a mined Transfer log.
function mintFixture() {
  const topic=id("Transfer(address,address,uint256)").slice(2);
  const mint=(recipient:string,amount:string)=>"60"+recipient+"35805460"+amount+"35019055"
    +"60"+amount+"35600052"+"60"+recipient+"3560007f"+topic+"60206000a3";
  const runtime=mint("00","20")+mint("40","60")+"00";
  const length=(runtime.length/2).toString(16).padStart(2,"0");
  return "0x60"+length+"600c60003960"+length+"6000f3"+runtime;
}

(executable ? test : test.skip)("mines native and token funding and requires human approval before local signing",async ()=>{
  const rpcPort=await port();
  const url="http://127.0.0.1:"+rpcPort+"/";
  const terms={network:"vexel-anvil-fixture"};
  node=spawn(executable!,["--host","127.0.0.1","--port",String(rpcPort),"--chain-id","31337","--silent"],
    {stdio:"ignore",windowsHide:true});
  let startError:Error|undefined;
  node.once("error",error=>{startError=error;});
  for (let attempt=0;attempt<100;attempt++) {
    if (startError) throw startError;
    try { await fetch(url,{signal:AbortSignal.timeout(150)}); break; }
    catch { if (attempt===99) throw new Error("Anvil did not start"); await new Promise(resolve=>setTimeout(resolve,100)); }
  }
  process.env.CRYPTO_RPC_ENDPOINTS=JSON.stringify({[terms.network]:[url]});
  const rpc=new JsonRpcProvider(url,undefined,{cacheTimeout:-1});
  const genesis=await rpc.send("eth_getBlockByNumber",["0x0",false]);
  const funder=await rpc.getSigner(0);
  const payout=Wallet.createRandom();
  await (await funder.sendTransaction({to:payout.address,value:parseEther("3")})).wait();
  const deployed=await (await funder.sendTransaction({data:mintFixture()})).wait();
  const contract=deployed!.contractAddress!.toLowerCase();
  app=await createApp();
  const db=app.get(Database);
  await migrate(db.pool);
  await app.listen(0,"127.0.0.1");
  base=await app.getUrl();
  const catalog=await staff(db,"catalog"),finance=await staff(db,"finance"),ops=await staff(db,"operations");
  const identityReviewer=await staff(db,"operations");
  const from=new Date(Date.now()-2000).toISOString(),to=new Date(Date.now()+180000).toISOString();
  async function approve(kind:string,scope:string,settings:object) {
    const proposal=await call("/admin/finance-authority/versions",catalog,{kind,scope,terms:settings,startsAt:from,endsAt:to});
    expect(proposal.status).toBe(201);
    const path="/admin/finance-authority/versions/"+proposal.body.id;
    expect((await call(path+"/review",finance,{reason:"Independent local-chain fixture review"})).status).toBe(201);
    expect((await call(path+"/activate",ops,{reason:"Local-chain fixture activation"})).status).toBe(201);
    return proposal.body.id as string;
  }
  await approve("currency","CAD",{currencyPrecision:2,accountingPrecision:2,minorUnits:2,rounding:"half_even",virtualFunding:true});
  await approve("chart","native-fixture",{functionalCurrency:"CAD",customerCash:"customer_cash",customerTrading:"customer_trading",
    customerClearing:"customer_clearing",paymentClearing:"payment_clearing",depositLiability:"deposit_liability",withdrawalLiability:"withdrawal_liability"});
  await approve("conversion","native-fixture:CAD",{functionalCurrency:"CAD"});
  await approve("payment_entitlement","vexel-native",{provider:"vexel-native",environment:"demo"});
  const chain=await approve("crypto_network",terms.network,{family:"evm",environment:"local_test",chainId:"31337",
    genesisHash:genesis.hash,confirmations:2,minimumNodes:1,withdrawalEnabled:true});
  const unconfigured=await approve("crypto_network","fixture-other-chain",{family:"evm",environment:"local_test",chainId:"31337",
    genesisHash:id("unconfigured-network-genesis-fixture"),confirmations:2,minimumNodes:1,withdrawalEnabled:false});
  expect(unconfigured).toBeTruthy();
  const otherAsset=await approve("crypto_asset","fixture-other-chain:native",{network:"fixture-other-chain",
    symbol:"TETH",contract:null,decimals:18,minimum:"1"});
  const native=await approve("crypto_asset",terms.network+":native",{...terms,symbol:"TETH",contract:null,decimals:18,minimum:"1000",
    withdrawalMaximum:parseEther("2").toString()});
  const token=await approve("crypto_asset",terms.network+":"+contract,{...terms,symbol:"TFIX",contract,decimals:6,minimum:"1000"});
  for (const asset of [native,token]) await approve("crypto_valuation",asset+":CAD",
    {environment:"local_test",rate:asset===native ? "200" : "2",sourceReference:"explicit local-only valuation fixture"});
  const xpub=HDNodeWallet.createRandom().neuter().extendedKey;
  const wallet=await approve("crypto_wallet","native-fixture:"+terms.network,{xpub,payoutAddress:payout.address,
    hotLimitUnits:parseEther("5").toString(),
    maxFeeUnits:parseEther("0.1").toString(),feeTreatment:"broker_pays"});
  const clients=await Promise.all([customer(),customer()]);
  const accounts=[];
  for (const token of clients) {
    const result=await call("/accounts",token,{currency:"CAD"});
    expect(result.status).toBe(201);
    await approve("accounting_assignment",result.body.id,{entity:"native-fixture",accountType:"cash"});
    accounts.push(result.body.id as string);
  }
  const [first,second]=accounts.map(account=>`/accounts/${account}/crypto`);
  const trading=await call("/accounts",clients[0],{currency:"CAD"});
  expect(trading.status).toBe(201);
  await approve("accounting_assignment",trading.body.id,{entity:"native-fixture",accountType:"retail"});
  const [firstAddress,secondAddress]=await Promise.all([call(first+"/address",clients[0],{assetId:native}),
    call(second+"/address",clients[1],{assetId:native})]);
  expect(firstAddress.status).toBe(201);
  expect(secondAddress.status).toBe(201);
  expect(firstAddress.body.address).not.toBe(secondAddress.body.address);
  expect((await call(first+"/address",clients[0],{assetId:native})).body.address).toBe(firstAddress.body.address);
  expect((await call(first+"/address",clients[0],{assetId:otherAsset})).status).toBe(409);
  const mined=await (await funder.sendTransaction({to:firstAddress.body.address,value:parseEther("0.5")})).wait();
  const detected=await call(first+"/detect",clients[0],{assetId:native,hash:mined!.hash});
  expect(detected.body.deposits).toEqual([expect.objectContaining({status:"confirming",confirmations:1})]);
  const deposit=detected.body.deposits[0].id;
  expect((await call(first+"/deposits/"+deposit+"/credit",clients[0],{})).status).toBe(409);
  expect((await call(second+"/detect",clients[1],{assetId:native,hash:mined!.hash})).body.deposits).toEqual([]);
  await rpc.send("evm_mine",[]);
  const [credited,repeated]=await Promise.all([call(first+"/deposits/"+deposit+"/credit",clients[0],{}),
    call(first+"/deposits/"+deposit+"/credit",clients[0],{})]);
  expect(credited.body).toMatchObject({amount:"100.00",status:"posted"});
  expect(repeated.body).toEqual(credited.body);
  const abi=AbiCoder.defaultAbiCoder();
  const minted=await (await funder.sendTransaction({to:contract,data:abi.encode(["address","uint256","address","uint256"],
    [firstAddress.body.address,1000000,secondAddress.body.address,2000000])})).wait();
  expect(minted!.logs).toHaveLength(2);
  expect((await call("/admin/crypto/scan",ops,{network:terms.network,height:String(minted!.blockNumber)})).body.observed).toBe(2);
  const parts=await Promise.all([call(first+"/detect",clients[0],{assetId:token,hash:minted!.hash}),
    call(second+"/detect",clients[1],{assetId:token,hash:minted!.hash})]);
  expect(parts.map(part=>part.body.deposits[0].index)).toEqual([0,1]);
  const unsupported=await (await funder.sendTransaction({data:mintFixture()})).wait();
  const unsupportedMint=await (await funder.sendTransaction({to:unsupported!.contractAddress!,data:abi.encode(
    ["address","uint256","address","uint256"],[firstAddress.body.address,1000000,secondAddress.body.address,2000000])})).wait();
  expect((await call(first+"/detect",clients[0],{assetId:token,hash:unsupportedMint!.hash})).body.deposits).toEqual([]);
  await rpc.send("evm_mine",[]);
  expect((await call(second+"/deposits/"+parts[1].body.deposits[0].id+"/credit",clients[1],{})).body.amount).toBe("4.00");
  const checkpoint=await rpc.send("evm_snapshot",[]);
  const lost=await (await funder.sendTransaction({to:firstAddress.body.address,value:parseEther("0.1")})).wait();
  const orphan=(await call(first+"/detect",clients[0],{assetId:native,hash:lost!.hash})).body.deposits[0].id;
  expect(await rpc.send("evm_revert",[checkpoint])).toBe(true);
  expect((await call(first+"/deposits/"+orphan+"/credit",clients[0],{})).status).toBe(409);
  expect((await call(first+"/deposits",clients[0])).body.deposits).toContainEqual(expect.objectContaining({id:orphan,status:"review"}));

  const destination=Wallet.createRandom().address;
  const withdrawal={assetId:native,destination,units:parseEther("0.1").toString()};
  const reqKey=randomUUID();
  expect((await call(first+"/withdrawals",ops,withdrawal,randomUUID())).status).toBe(403);
  expect((await call(first+"/withdrawals",clients[0],withdrawal,reqKey)).status).toBe(409);
  process.env.VEXEL_LOCAL_DOCUMENT_RETENTION_DAYS="7";
  const document={contentType:"application/pdf",document:Buffer.from("%PDF-1.4\nfictional check").toString("base64")};
  delete process.env.VEXEL_LOCAL_DOCUMENT_SCANNER;
  const quarantined=await call("/identity/verification",clients[0],document);
  expect(quarantined.body.documentStatus).toBe("scanner_unavailable");
  const quarantineRoute="/admin/identity/"+quarantined.body.id;
  expect((await call(quarantineRoute+"/document",ops)).status).toBe(404);
  expect((await call(quarantineRoute+"/review",ops,{decision:"approved",feedback:"Must remain unavailable"})).status).toBe(409);
  expect((await call(quarantineRoute+"/delete-expired",ops,{})).status).toBe(409);
  await db.pool.query("UPDATE vexel.identity_document_objects SET expires_at=now()-interval '1 second' WHERE submission_id=$1",[quarantined.body.id]);
  expect((await call(quarantineRoute+"/delete-expired",finance,{})).status).toBe(403);
  expect((await call(quarantineRoute+"/delete-expired",ops,{})).body.status).toBe("deleted");
  process.env.VEXEL_LOCAL_DOCUMENT_SCANNER="fixture";
  const submission=await call("/identity/verification",clients[0],document);
  expect(submission.body).toMatchObject({status:"pending_review"});
  const identity="/admin/identity/"+submission.body.id;
  expect((await call(identity+"/document",clients[1])).status).toBe(403);
  expect((await call(identity+"/review",finance,{decision:"approved",feedback:"Fictional test identity checked"})).status).toBe(403);
  expect((await call(identity+"/review",identityReviewer,{decision:"approved",feedback:"Fictional test identity checked"})).body.status).toBe("approved");
  const request=await call(first+"/withdrawals",clients[0],withdrawal,reqKey);
  expect(request.body).toMatchObject({status:"pending_approval"});
  expect((await call(first+"/withdrawals",clients[0],withdrawal,reqKey)).body).toEqual(request.body);
  let service=app.get(CryptoWithdrawals);
  let signatures=0;
  const signing={async sign(_:string,unsigned:string) {
    signatures++;
    const tx=Transaction.from(unsigned);
    tx.signature=payout.signingKey.sign(tx.unsignedHash);
    return tx.serialized;
  }};
  await expect(service.process(request.body.id,signing)).rejects.toThrow("Manual withdrawal approval");
  expect(signatures).toBe(0);
  const refused=await call(first+"/withdrawals",clients[0],withdrawal,randomUUID());
  expect((await call("/admin/crypto/withdrawals/"+refused.body.id+"/decision",ops,{decision:"rejected"})).body.status).toBe("rejected");
  await expect(service.process(refused.body.id,signing)).rejects.toThrow("Manual withdrawal approval");
  expect((await db.pool.query("SELECT reserved::text FROM vexel.crypto_reserved_balances WHERE account_id=$1",[accounts[0]])).rows[0].reserved)
    .toBe("20.00");
  expect((await call("/transfers",clients[0],{sourceId:accounts[0],destinationId:trading.body.id,currency:"CAD",amount:"90"},randomUUID())).status).toBe(409);
  const decision="/admin/crypto/withdrawals/"+request.body.id+"/decision";
  expect((await call(decision,clients[0],{decision:"approved"})).status).toBe(403);
  expect((await call(decision,ops,{decision:"approved"})).status).toBe(409);
  const review=await call("/admin/crypto/withdrawals/"+request.body.id+"/review",ops,{});
  expect(review.body).toMatchObject({units:withdrawal.units,destination:destination.toLowerCase(),reviewId:expect.any(String),
    unsigned:expect.any(String),fee:expect.any(String)});
  expect(signatures).toBe(0);
  expect((await call(decision,ops,{decision:"approved",reviewId:randomUUID()})).status).toBe(409);
  expect(await call(decision,identityReviewer,{decision:"approved",reviewId:review.body.reviewId})).toMatchObject({status:409,
    body:{message:"Withdrawal approval requires a different staff member from the identity reviewer"}});
  expect((await call(decision,ops,{decision:"approved",reviewId:review.body.reviewId})).body.status).toBe("approved");
  await expect(service.process(request.body.id,{async sign(_,unsigned) {
    const tx=Transaction.from(unsigned);
    tx.to=Wallet.createRandom().address;
    tx.signature=payout.signingKey.sign(tx.unsignedHash);
    return tx.serialized;
  }})).rejects.toThrow("Signed transaction differs from approved intent");
  expect((await db.pool.query("SELECT 1 FROM vexel.crypto_withdrawal_signed WHERE withdrawal_id=$1",[request.body.id])).rowCount).toBe(0);
  await expect(service.process(request.body.id,{sign:async()=>{throw new Error("Fixture signer refused");}})).rejects.toThrow("Fixture signer refused");
  await app.close();
  app=await createApp();
  await app.listen(0,"127.0.0.1");
  base=await app.getUrl();
  service=app.get(CryptoWithdrawals);
  const proxyPort=await port();
  const proxy=httpServer(async (req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body=Buffer.concat(chunks).toString();
    if (JSON.parse(body).method==="eth_sendRawTransaction") { res.writeHead(503).end(); return; }
    const upstream=await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body});
    res.writeHead(upstream.status,{"Content-Type":"application/json"}).end(await upstream.text());
  });
  await new Promise<void>(resolve=>proxy.listen(proxyPort,"127.0.0.1",resolve));
  try {
    process.env.CRYPTO_RPC_ENDPOINTS=JSON.stringify({[terms.network]:["http://127.0.0.1:"+proxyPort+"/"]});
    await expect(service.process(request.body.id,signing)).rejects.toThrow("Broadcast outcome unknown");
    expect(signatures).toBe(1);
    expect((await call(first+"/withdrawals",clients[0])).body.withdrawals).toContainEqual(expect.objectContaining({id:request.body.id,status:"signed"}));
  } finally {
    process.env.CRYPTO_RPC_ENDPOINTS=JSON.stringify({[terms.network]:[url]});
    proxy.closeAllConnections();
    await new Promise<void>((resolve,reject)=>proxy.close(error=>error ? reject(error) : resolve()));
  }
  const broadcast=await service.process(request.body.id,signing);
  expect(BigInt(broadcast.maximumNetworkFeeUnits)).toBeGreaterThan(0n);
  expect((await service.process(request.body.id,signing)).hash).toBe(broadcast.hash);
  expect(signatures).toBe(1);
  expect((await call(first+"/withdrawals/"+request.body.id+"/settle",clients[0],{})).status).toBe(409);
  await rpc.send("evm_mine",[]);
  expect((await call(first+"/withdrawals/"+request.body.id+"/settle",clients[0],{})).body.amount).toBe("20.00");
  expect((await rpc.getBalance(destination)).toString()).toBe(withdrawal.units);
  expect((await call("/admin/crypto/wallets/"+wallet+"/assets/"+native,finance)).body).toMatchObject({
    units:(await rpc.getBalance(payout.address)).toString(),assetVersion:native,
  });
  expect((await call("/transfers",clients[0],{sourceId:accounts[0],destinationId:trading.body.id,currency:"CAD",amount:"10"},randomUUID())).status).toBe(201);
  expect((await call("/admin/entity-accounting/native-fixture/reconciliation",finance)).body.reconciled).toBe(true);
  expect((await call("/admin/crypto/inventory",finance)).body.exceptions).toEqual([]);
  expect((await call("/admin/crypto/networks/"+chain+"/pause",ops,{reason:"Local failure drill"})).body.changed).toBe(true);
  expect((await call(first+"/withdrawals",clients[0],withdrawal,randomUUID())).status).toBe(409);
  rpc.destroy();
});

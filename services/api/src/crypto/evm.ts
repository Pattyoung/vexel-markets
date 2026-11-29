import { getAddress, id, Transaction } from "ethers";

export const hashPattern=/^0x[0-9a-f]{64}$/;
const quantity=/^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const transferTopic=id("Transfer(address,address,uint256)");
export type ChainPolicy={network:string;chainId:string;genesisHash:string;confirmations:number;minimumNodes:number};
export type Transfer={index:number;destination:string;contract:string|null;units:string};
export interface ChainTransaction {
  hash:string; blockHash:string; height:string; confirmations:number; sender:string;
  transfers:Transfer[]; networkFeeUnits:string;
}
interface Block { hash:string;number:string;transactions:string[] }
interface RpcTx { hash:string;blockHash:string;from:string;to:string|null;value:string;input:string }
interface Log { address:string;topics:string[];data:string;removed?:boolean }
interface Receipt {transactionHash:string;blockHash:string;blockNumber:string;status:string;logs:Log[];gasUsed:string;effectiveGasPrice:string}

export interface BlockchainAdapter {
  inspect(hash:string):Promise<ChainTransaction|undefined>;
  block(height:string):Promise<Block>;
}
export interface SigningBoundary {
  // Enforce token, treasury policy, limits and approvals independently. Cache by withdrawal ID.
  sign(requestId:string, authorizedUnsignedTransaction:string):Promise<string>;
}

export class LocalSigningBoundary implements SigningBoundary {
  private readonly endpoint:URL;
  constructor(endpoint:string) {
    this.endpoint=new URL(endpoint);
    if (!["127.0.0.1","[::1]"].includes(this.endpoint.hostname) || this.endpoint.protocol!=="http:"
      || this.endpoint.username || this.endpoint.password || this.endpoint.search || this.endpoint.hash
      || this.endpoint.pathname!=="/v1/sign") throw new Error("Local signing endpoint is invalid");
  }

  async sign(requestId:string,authorizedUnsignedTransaction:string) {
    const response=await fetch(this.endpoint,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({requestId,unsignedTransaction:authorizedUnsignedTransaction}),
      redirect:"error",signal:AbortSignal.timeout(4000)});
    if (!response.ok) throw new Error("Signing service denied the request");
    const result=await response.json() as {rawTransaction?:string};
    if (typeof result.rawTransaction!=="string" || !/^0x[0-9a-f]{2,1200}$/.test(result.rawTransaction)) {
      throw new Error("Signing service returned invalid bytes");
    }
    return result.rawTransaction;
  }
}

export function evmAddress(value:string) {
  const address=getAddress(value).toLowerCase();
  if (address==="0x"+"0".repeat(40)) throw new Error("Zero address is unavailable");
  return address;
}

export class EvmNodeSet implements BlockchainAdapter {
  private readonly endpoints:URL[];

  constructor(readonly policy:ChainPolicy,urls:string[]) {
    this.endpoints=[...new Set(urls)].map(value=>new URL(value));
    if (this.endpoints.length<policy.minimumNodes || this.endpoints.length>5 ||
      this.endpoints.some(url=>!["127.0.0.1","[::1]"].includes(url.hostname)
        || url.protocol!=="http:" || url.username || url.password || url.search || url.hash || url.pathname!=="/")) {
      throw new Error("Approved loopback node quorum is unavailable");
    }
  }

  private async call<T>(node:URL,method:string,params:unknown[]=[]):Promise<T> {
    const response=await fetch(node,{method:"POST",headers:{"Content-Type":"application/json"},redirect:"error",
      body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(4000)});
    if (!response.ok) throw new Error("RPC request failed");
    const value=await response.json() as {id?:number;result?:T;error?:unknown};
    if (value.id!==1 || value.error || !Object.hasOwn(value,"result")) throw new Error("RPC returned no usable result");
    return value.result as T;
  }

  private async verified<T>(query:(node:URL)=>Promise<T>) {
    const attempts=await Promise.allSettled(this.endpoints.map(async node=>{
      const [chain,genesis]=await Promise.all([this.call<string>(node,"eth_chainId"),
        this.call<Block>(node,"eth_getBlockByNumber",["0x0",false])]);
      if (!quantity.test(chain) || BigInt(chain).toString()!==this.policy.chainId || genesis?.hash!==this.policy.genesisHash) {
        throw new Error("RPC chain identity mismatch");
      }
      return query(node);
    }));
    const good=attempts.flatMap(result=>result.status==="fulfilled" ? [result.value] : []);
    if (good.length<this.policy.minimumNodes) throw new Error("RPC quorum unavailable");
    return good;
  }

  private common<T>(values:T[]):T {
    if (!values.every(value=>JSON.stringify(value)===JSON.stringify(values[0]))) throw new Error("Independent nodes disagree");
    return values[0];
  }

  async block(height:string) {
    if (!quantity.test(height)) throw new Error("Invalid block height");
    return this.common(await this.verified(async node=>{
      const b=await this.call<Block|null>(node,"eth_getBlockByNumber",[height,false]);
      if (!b || !hashPattern.test(b.hash) || b.number!==height || b.transactions.length>250 ||
          !b.transactions.every(hash=>hashPattern.test(hash))) throw new Error("Block unavailable for bounded scan");
      return {hash:b.hash,number:b.number,transactions:b.transactions};
    }));
  }

  async inspect(hash:string) {
    if (!hashPattern.test(hash)) throw new Error("Invalid transaction hash");
    const agreed=await this.verified(async node=>{
      const [tx,receipt,head]=await Promise.all([
        this.call<RpcTx|null>(node,"eth_getTransactionByHash",[hash]),
        this.call<Receipt|null>(node,"eth_getTransactionReceipt",[hash]),
        this.call<string>(node,"eth_blockNumber")]);
      if (!tx || !receipt || receipt.status==="0x0") return null;
      if (receipt.status!=="0x1" || tx.hash!==hash || receipt.transactionHash!==hash
        || tx.blockHash!==receipt.blockHash || !hashPattern.test(receipt.blockHash)
        || !quantity.test(head) || !quantity.test(receipt.blockNumber) || !quantity.test(receipt.gasUsed)
        || !quantity.test(receipt.effectiveGasPrice)) throw new Error("Receipt evidence is inconsistent");
      const block=await this.call<Block|null>(node,"eth_getBlockByNumber",[receipt.blockNumber,false]);
      if (!block || block.hash!==receipt.blockHash || !block.transactions.includes(hash)) return null;
      const confirmations=BigInt(head)-BigInt(receipt.blockNumber)+1n;
      if (confirmations<=0n || confirmations>2147483647n) throw new Error("Invalid confirmation depth");
      const transfers:Transfer[]=[];
      if (tx.to && tx.input==="0x" && quantity.test(tx.value) && BigInt(tx.value)>0n) {
        transfers.push({index:-1,destination:evmAddress(tx.to),contract:null,units:BigInt(tx.value).toString()});
      }
      receipt.logs.forEach((log,index)=>{
        if (log.removed || log.topics.length!==3 || log.topics[0]!==transferTopic ||
            !/^0x0{24}[0-9a-f]{40}$/.test(log.topics[2]) || !hashPattern.test(log.data) || BigInt(log.data)===0n) return;
        const destination="0x"+log.topics[2].slice(-40);
        if (destination!=="0x"+"0".repeat(40)) transfers.push({
          index,destination,contract:evmAddress(log.address),units:BigInt(log.data).toString(),
        });
      });
      return {transaction:{hash,blockHash:receipt.blockHash,height:BigInt(receipt.blockNumber).toString(),
        sender:evmAddress(tx.from),transfers,networkFeeUnits:(BigInt(receipt.gasUsed)*BigInt(receipt.effectiveGasPrice)).toString()},
        confirmations:Number(confirmations)};
    });
    const transaction=this.common(agreed.map(row=>row?.transaction ?? null));
    return transaction ? {...transaction,confirmations:Math.min(...agreed.map(row=>row!.confirmations))} : undefined;
  }

  async finalFailure(hash:string) {
    return this.common(await this.verified(async node=>{
      const r=await this.call<Receipt|null>(node,"eth_getTransactionReceipt",[hash]);
      if (!r || r.transactionHash!==hash || r.status!=="0x0" || !quantity.test(r.blockNumber)
        || !quantity.test(r.gasUsed) || !quantity.test(r.effectiveGasPrice)) return null;
      const [block,head]=await Promise.all([this.call<Block|null>(node,"eth_getBlockByNumber",[r.blockNumber,false]),
        this.call<string>(node,"eth_blockNumber")]);
      if (!block || block.hash!==r.blockHash || !block.transactions.includes(hash) || !quantity.test(head)
        || BigInt(head)-BigInt(r.blockNumber)+1n<BigInt(this.policy.confirmations)) return null;
      return {blockHash:r.blockHash,networkFeeUnits:(BigInt(r.gasUsed)*BigInt(r.effectiveGasPrice)).toString()};
    }));
  }

  async estimate(from:string,to:string,value:bigint,data:string) {
    const result=await this.verified(async node=>{
      const [gas,price,nonce,balance]=await Promise.all([
        this.call<string>(node,"eth_estimateGas",[{from,to,value:"0x"+value.toString(16),data}]),
        this.call<string>(node,"eth_gasPrice"),this.call<string>(node,"eth_getTransactionCount",[from,"pending"]),
        this.call<string>(node,"eth_getBalance",[from,"pending"])]);
      if (![gas,price,nonce,balance].every(x=>quantity.test(x))) throw new Error("Invalid treasury fee or nonce data");
      return {gas,price,nonce,balance};
    });
    return this.common(result);
  }

  async balance(address:string,contract:string|null) {
    return this.common(await this.verified(async node=>{
      const head=await this.call<Block|null>(node,"eth_getBlockByNumber",["latest",false]);
      if (!head || !hashPattern.test(head.hash) || !quantity.test(head.number)) throw new Error("Treasury head unavailable");
      const raw=contract
        ? await this.call<string>(node,"eth_call",[{to:contract,data:"0x70a08231"+"0".repeat(24)+address.slice(2)},head.number])
        : await this.call<string>(node,"eth_getBalance",[address,head.number]);
      if (!/^0x[0-9a-f]{1,64}$/.test(raw)) throw new Error("Treasury balance unavailable");
      const confirmed=await this.call<Block|null>(node,"eth_getBlockByNumber",[head.number,false]);
      if (confirmed?.hash!==head.hash) throw new Error("Treasury balance block changed");
      return {units:BigInt(raw).toString(),blockHash:head.hash,height:BigInt(head.number).toString()};
    }));
  }

  async broadcast(raw:string) {
    const hash=Transaction.from(raw).hash;
    if (!hash) throw new Error("Transaction is unsigned");
    await this.verified(async node=>{
      const known=await this.call<RpcTx|null>(node,"eth_getTransactionByHash",[hash]);
      if (known?.hash===hash) return hash;
      if (await this.call<string>(node,"eth_sendRawTransaction",[raw])!==hash) throw new Error("Broadcast identity mismatch");
      return hash;
    });
    return hash;
  }
}

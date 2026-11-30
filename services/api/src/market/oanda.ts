import { randomUUID } from "node:crypto";
import { atoms } from "./pricing";
import type { Delivery,MarketDataProvider } from "./provider";

export const oandaProvider="oanda";
export const oandaPricingDataset="v20-account-pricing";

export class OandaReferenceProvider implements MarketDataProvider {
  readonly id=oandaProvider;
  private controller?:AbortController;
  private pump?:Promise<void>;
  private queue:Delivery[]=[];
  private lastHeartbeat=0;
  private failed=false;

  constructor(private readonly account:string,private readonly token:string,private readonly symbols:string[],
    private readonly request:typeof fetch=fetch) {}

  async connect() {
    await this.close();
    if (!/^\d+(?:-\d+)+$/.test(this.account) || !this.token || !this.symbols.length ||
      !this.symbols.every(symbol=>/^[A-Z0-9_]{1,40}$/.test(symbol))) throw new Error("Invalid reference feed configuration");
    const epoch=randomUUID(),controller=new AbortController();
    this.controller=controller;
    this.failed=false;
    this.lastHeartbeat=Date.now();
    const url=new URL("https://stream-fxtrade.oanda.com/v3/accounts/"+this.account+"/pricing/stream");
    url.searchParams.set("instruments",this.symbols.join(","));
    url.searchParams.set("snapshot","true");
    const timeout=setTimeout(()=>controller.abort(),10000);
    try {
      const response=await this.request(url,{headers:{Authorization:"Bearer "+this.token},signal:controller.signal,redirect:"error"});
      if (!response.ok || !response.body) throw new Error("Reference pricing stream unavailable");
      this.pump=this.consume(response.body,epoch,controller.signal).catch(()=>{}).finally(()=>{this.failed=true;});
    } finally {clearTimeout(timeout);}
  }

  private async consume(body:ReadableStream<Uint8Array>,epoch:string,signal:AbortSignal) {
    const reader=body.getReader(),decoder=new TextDecoder(),seen=new Map<string,string>();
    let buffered="";
    const abort=()=>void reader.cancel().catch(()=>{});
    signal.addEventListener("abort",abort,{once:true});
    try {
      while (!signal.aborted) {
        const {done,value}=await reader.read();
        if (done) return;
        buffered+=decoder.decode(value,{stream:true});
        if (buffered.length>262144) throw new Error("Reference frame exceeds limit");
        let end:number;
        while ((end=buffered.indexOf("\n"))>=0) {
          const line=buffered.slice(0,end).trim();
          buffered=buffered.slice(end+1);
          if (!line) continue;
          const message=JSON.parse(line);
          if (message.type==="HEARTBEAT") {this.lastHeartbeat=Date.now();continue;}
          if (message.type!=="PRICE" || !this.symbols.includes(message.instrument) ||
            typeof message.time!=="string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{1,9}Z$/.test(message.time) ||
            !Number.isFinite(Date.parse(message.time))) continue;
          if (message.tradeable===false || (message.status!==undefined && message.status!=="tradeable"))
            throw new Error("Provider instrument is unavailable");
          const sequence=(message.time as string).replace(/\.(\d+)Z$/,(_full,fraction:string)=>"."+fraction.padEnd(9,"0")+"Z");
          const symbol:string=message.instrument;
          if ((seen.get(symbol) ?? "")>=sequence) continue;
          const bid=bestPrice(message.bids,true),ask=bestPrice(message.asks,false);
          if (!bid || !ask || atoms(bid)!>atoms(ask)!) throw new Error("Invalid reference bid or ask");
          seen.set(symbol,sequence);
          if (this.queue.length>=1000) throw new Error("Reference queue overflow");
          const receivedAt=Date.now();
          this.lastHeartbeat=receivedAt;
          const sourceAt=Date.parse(message.time);
          this.queue.push({provider:this.id,dataset:oandaPricingDataset,symbol,bid,ask,epoch,sourceAt:new Date(sourceAt).toISOString(),
            receivedAt,replayAt:sourceAt,sourceSequence:sequence,raw:message});
        }
      }
    } finally {
      signal.removeEventListener("abort",abort);
      await reader.cancel().catch(()=>{});
      reader.releaseLock();
    }
  }

  async read(now:number) {
    if (this.failed || now-this.lastHeartbeat>15000) throw new Error("Reference pricing stream disconnected");
    return this.queue.shift();
  }

  async close() {
    this.controller?.abort();
    await this.pump;
    this.controller=undefined;
    this.pump=undefined;
    this.queue=[];
  }
}

function bestPrice(levels:unknown,bid:boolean) {
  if (!Array.isArray(levels)) return;
  let best:{value:string;units:bigint}|undefined;
  for (const level of levels) {
    const value=level?.price,units=atoms(value);
    if (!units || typeof value!=="string") return;
    if (!best || (bid ? units>best.units : units<best.units)) best={value,units};
  }
  return best?.value;
}

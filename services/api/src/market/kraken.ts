import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { atoms } from "./pricing";
import type { Delivery, MarketDataProvider } from "./provider";

export const krakenProvider="kraken-spot";
export const krakenBookDataset="kraken-spot-wsv2-book";
type Level={price:string;qty:string};
type Book={symbol:string;bids:Level[];asks:Level[];checksum:string;timestamp?:string};
const plain=/^\d{1,16}(?:\.\d{1,18})?$/;
const canonical=(s:string)=>s.includes(".") ? s.replace(/0+$/,"").replace(/\.$/,"") : s;

export function checksum(levels:Level[]) {
  const data=levels.map(({price,qty})=>[price,qty].map(value=>value.replace(".","").replace(/^0+/,"")).join("")).join("");
  let crc=0xffffffff;
  for (const ch of data) {
    crc^=ch.charCodeAt(0);
    for (let bit=0;bit<8;bit++) crc=(crc>>>1)^((crc&1) ? 0xedb88320 : 0);
  }
  return (crc^0xffffffff)>>>0;
}

export class KrakenBook {
  private bids=new Map<string,Level>();
  private asks=new Map<string,Level>();
  private ready=false;
  private lastTime?:string;
  private lastChecksum?:string;
  private frame=0;

  apply(type:string,book:Book) {
    if (type!=="snapshot" && (type!=="update" || !this.ready)) throw new Error("Book requires a fresh snapshot");
    if (!Array.isArray(book.bids) || !Array.isArray(book.asks) || !/^\d{1,10}$/.test(book.checksum)) throw new Error("Invalid book");
    let sourceSequence:string|undefined;
    if (type==="snapshot") {this.bids.clear();this.asks.clear();this.lastTime=undefined;this.frame=0;}
    else {
      const timestamp=book.timestamp;
      if (typeof timestamp!=="string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(timestamp)
        || !Number.isFinite(Date.parse(timestamp))) throw new Error("Exchange timestamp missing");
      const [seconds,fraction=""]=timestamp.slice(0,-1).split(".");
      const sequence=seconds+"."+fraction.padEnd(9,"0")+"Z";
      if (sequence===this.lastTime && book.checksum===this.lastChecksum) return;
      // Kraken supplies transport order and CRC, with timestamps that may repeat or regress.
      // Apply every delta to the book and suppress regressed timestamps from the pricing stream.
      if (!this.lastTime || sequence>=this.lastTime) {
        this.lastTime=sequence;
        sourceSequence=sequence+":"+String(++this.frame).padStart(12,"0");
      }
    }
    const side=(map:Map<string,Level>,levels:Level[],buy:boolean)=>{
      for (const level of levels) {
        if (typeof level.price!=="string" || typeof level.qty!=="string" || !plain.test(level.price) || !plain.test(level.qty)
          || !atoms(canonical(level.price))) throw new Error("Invalid depth level");
        const key=canonical(level.price);
        if (/[1-9]/.test(level.qty)) map.set(key,level);
        else map.delete(key);
      }
      const sorted=[...map.values()].sort((a,b)=>{
        const left=atoms(canonical(a.price))!,right=atoms(canonical(b.price))!;
        return left===right ? 0 : (left>right)===buy ? -1 : 1;
      });
      for (const level of sorted.slice(10)) map.delete(canonical(level.price));
      return sorted.slice(0,10);
    };
    const asks=side(this.asks,book.asks,false), bids=side(this.bids,book.bids,true);
    if (!asks.length || !bids.length || checksum([...asks,...bids])!==Number(book.checksum)
      || atoms(canonical(bids[0].price))!>=atoms(canonical(asks[0].price))!) throw new Error("Order book integrity failed");
    this.ready=true;
    this.lastChecksum=book.checksum;
    return sourceSequence ? {bid:canonical(bids[0].price),ask:canonical(asks[0].price),
      sourceAt:new Date(Date.parse(book.timestamp!)).toISOString(),sourceSequence} : undefined;
  }
}

export class KrakenProvider implements MarketDataProvider {
  readonly id=krakenProvider;
  private ws?:WebSocket;
  private failure?:Error;
  private lastMessage=0;
  private epoch="";
  private queue:Delivery[]=[];
  private books=new Map<string,KrakenBook>();
  private trades=new Map<string,bigint>();
  tradeUpdates=0;
  constructor(private readonly symbols:string[]) {
    if (!symbols.length || symbols.length>50 || symbols.some(s=>!(/^[A-Z0-9]{2,15}\/[A-Z0-9]{2,15}$/.test(s)))) {
      throw new Error("Invalid Kraken symbols");
    }
    const source=JSON.parse("1.00",((_key:string,_value:unknown,context?:{source?:string})=>context?.source ?? null) as never);
    if (source!=="1.00") throw new Error("Live Kraken feed requires lossless JSON number support");
  }

  async connect() {
    await this.close();
    this.failure=undefined;this.epoch=randomUUID();this.lastMessage=Date.now();
    const ws=new WebSocket("wss://ws.kraken.com/v2",{handshakeTimeout:6000,maxPayload:512*1024,perMessageDeflate:false});
    this.ws=ws;
    ws.on("error",()=>{if (this.ws===ws) this.failure??=new Error("Kraken transport error");});
    ws.on("close",()=>{if (this.ws===ws) this.failure??=new Error("Kraken connection closed");});
    ws.on("message",bytes=>{
      if (this.ws!==ws || this.failure) return;
      try {
        this.lastMessage=Date.now();
        const message=JSON.parse(bytes.toString(),((_key:string,value:unknown,context?:{source?:string})=>
          typeof value==="number" ? context?.source ?? (()=>{throw new Error("Lossless numbers required");})() : value) as never);
        if (message.success===false) throw new Error("Subscription rejected");
        if (message.channel==="status" && message.data?.[0]?.system!=="online") throw new Error("Exchange not online");
        if (message.channel==="trade" && message.type==="update") {
          for (const trade of message.data) {
            if (!this.symbols.includes(trade.symbol) || !/^\d+$/.test(trade.trade_id) || !atoms(canonical(trade.price))) continue;
            const id=BigInt(trade.trade_id);
            if (id<=(this.trades.get(trade.symbol) ?? -1n)) continue;
            const timestamp=Date.parse(trade.timestamp);
            if (!Number.isFinite(timestamp) || this.queue.length>=1000) throw new Error("Trade evidence unavailable");
            this.trades.set(trade.symbol,id);
            this.tradeUpdates++;
            this.queue.push({provider:this.id,dataset:krakenBookDataset,symbol:trade.symbol,tradeId:trade.trade_id,
              sourceAt:new Date(timestamp).toISOString(),receivedAt:this.lastMessage,replayAt:timestamp,
              epoch:this.epoch,raw:trade,bid:null,ask:null});
          }
        }
        if (message.channel!=="book") return;
        for (const book of message.data as Book[]) {
          if (!this.symbols.includes(book.symbol)) throw new Error("Unexpected symbol");
          const model=this.books.get(book.symbol) ?? new KrakenBook();
          this.books.set(book.symbol,model);
          const top=model.apply(message.type,book);
          if (!top) continue;
          const receivedAt=this.lastMessage;
          if (this.queue.length>=1000) throw new Error("Feed backpressure");
          this.queue.push({...top,provider:this.id,dataset:krakenBookDataset,symbol:book.symbol,receivedAt,
            replayAt:Date.parse(top.sourceAt),epoch:this.epoch,raw:{book,sourceTimestamp:book.timestamp}});
        }
      } catch (error) {this.failure=error instanceof Error ? error : new Error("Kraken payload rejected");ws.terminate();}
    });
    await new Promise<void>((resolve,reject)=>{
      ws.once("error",reject);
      ws.once("close",()=>reject(new Error("Connection closed")));
      ws.once("open",()=>{
        ws.send(JSON.stringify({method:"subscribe",params:{channel:"book",symbol:this.symbols,depth:10,snapshot:true}}));
        ws.send(JSON.stringify({method:"subscribe",params:{channel:"trade",symbol:this.symbols,snapshot:false}}));
        resolve();
      });
    });
  }

  async read(now:number) {
    if (this.failure) throw this.failure;
    if (now-this.lastMessage>10000) throw new Error("Kraken connection unavailable");
    return this.queue.shift();
  }

  async close() {
    const ws=this.ws;this.ws=undefined;
    ws?.terminate();
    this.queue=[];this.books.clear();this.trades.clear();
  }
}

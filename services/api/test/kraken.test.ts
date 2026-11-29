import { crc32 } from "node:zlib";
import { KrakenBook, KrakenProvider } from "../src/market/kraken";
import { price, unavailable } from "../src/market/pricing";

const bids=[{price:"100.00",qty:"1.2500"}],asks=[{price:"100.01",qty:"2.0000"}];
const original=String(crc32("10001200001000012500"));
const timestamp="2026-11-29T12:00:00.000001Z";

test("the Node runtime supports lossless parsing before Kraken connects",()=>{
 expect(()=>new KrakenProvider(["BTC/USD"])).not.toThrow();
 expect(JSON.parse("100.0100",((_key: string,value: unknown,context: { source: string })=>
   typeof value==="number" ? context.source : value) as (key: string,value: unknown)=>unknown)).toBe("100.0100");
});

test("requires snapshot and validates a lossless book checksum",()=>{
 const book=new KrakenBook();
 expect(()=>book.apply("update",{symbol:"BTC/USD",bids,asks,checksum:original,timestamp})).toThrow("snapshot");
 expect(book.apply("snapshot",{symbol:"BTC/USD",bids,asks,checksum:original})).toBeUndefined();
 expect(book.apply("update",{symbol:"BTC/USD",bids:[],asks:[],checksum:original,timestamp}))
   .toMatchObject({bid:"100",ask:"100.01",sourceAt:"2026-11-29T12:00:00.000Z"});
 expect(book.apply("update",{symbol:"BTC/USD",bids:[],asks:[],checksum:original,timestamp})).toBeUndefined();
 expect(book.apply("update",{symbol:"BTC/USD",bids:[],asks:[],checksum:original,timestamp:"2026-11-29T11:59:59Z"}))
   .toBeUndefined();
 expect(()=>book.apply("update",{symbol:"BTC/USD",bids:[],asks:[],checksum:"1",timestamp:"2026-11-29T12:00:01Z"}))
   .toThrow("integrity");
});

test("live ordering accepts distinct sub-millisecond observations without extending source freshness",()=>{
 const at=Date.parse("2026-11-29T12:00:00Z");
 const rules={tick:"0.01",spreadTicks:2,maxAgeMs:1000,futureSkewMs:0,maxMoveBps:100,recoveryTicks:2};
 const tick={raw:{},bid:"100",ask:"100.01",sourceAt:new Date(at).toISOString(),receivedAt:at+5,replayAt:at,epoch:"fixture"};
 const start=price(rules,unavailable("startup"),{...tick,sourceSequence:"000001"},at+5);
 expect(price(rules,start.state,{...tick,sourceSequence:"000002"},at+5).quote?.validUntil).toBe(at+1000);
 expect(price(rules,start.state,{...tick,sourceSequence:"000002"},at+1001).reason).toBe("stale_reference");
});

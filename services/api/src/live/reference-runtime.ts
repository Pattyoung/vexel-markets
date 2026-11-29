import { ConnectionManager } from "../market/connection";
import { KrakenProvider,krakenBookDataset,krakenProvider } from "../market/kraken";
import { ReferenceMarket } from "./reference-market";

export function startReferenceRuntime(market:ReferenceMarket){
  let manager:ConnectionManager|undefined;
  let symbols:string[]=[];
  let refreshAt=0;
  let pending:Promise<void>|undefined;
  const cycle=async()=>{
    const now=Date.now();
    if (now>=refreshAt) {
      refreshAt=now+5000;
      const approved=await market.mappings(krakenProvider,krakenBookDataset);
      const next=approved.length<=50 ? approved : [];
      if (next.join(",")!==symbols.join(",")) {
        await manager?.close();
        manager=next.length ? new ConnectionManager(new KrakenProvider(next),market,5000) : undefined;
        symbols=next;
      }
    }
    await manager?.cycle(Date.now());
  };
  const timer=setInterval(()=>{
    if (pending) return;
    pending=cycle().catch(async()=>{
      console.error("Live reference feed cycle unavailable");
      await market.guard(krakenProvider,"feed_processing_error").catch(()=>{});
    }).finally(()=>{pending=undefined;});
  },250);
  return async()=>{clearInterval(timer);await pending;await manager?.close();};
}

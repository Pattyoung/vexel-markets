import { ConnectionManager } from "../market/connection";
import { KrakenProvider,krakenBookDataset,krakenProvider } from "../market/kraken";
import { ReferenceMarket } from "./reference-market";
import type { MarketDataProvider } from "../market/provider";
import { OandaReferenceProvider,oandaPricingDataset,oandaProvider } from "../market/oanda";

export type ReferenceFeed={provider:string;dataset:string;maxSymbols:number;create:(symbols:string[])=>MarketDataProvider};
const approvedAdapters:ReferenceFeed[]=[{provider:krakenProvider,dataset:krakenBookDataset,maxSymbols:50,
  create:symbols=>new KrakenProvider(symbols)}];

function configuredAdapters():ReferenceFeed[] {
  const account=process.env.VEXEL_OANDA_REFERENCE_ACCOUNT,token=process.env.VEXEL_OANDA_REFERENCE_TOKEN;
  return process.env.VEXEL_OANDA_REFERENCE_ENABLED==="true" && account && token ? [...approvedAdapters,
    {provider:oandaProvider,dataset:oandaPricingDataset,maxSymbols:50,create:symbols=>new OandaReferenceProvider(account,token,symbols)}]
    : approvedAdapters;
}

export function startReferenceRuntime(market:ReferenceMarket,adapters:readonly ReferenceFeed[]=configuredAdapters()){
  const states=adapters.map(feed=>({feed,symbols:[] as string[],manager:undefined as ConnectionManager|undefined}));
  let refreshAt=0;
  let pending:Promise<void>|undefined;
  const cycle=async()=>{
    const now=Date.now();
    const refresh=now>=refreshAt;
    if (refresh) refreshAt=now+5000;
    await Promise.all(states.map(async state=>{
      const {feed}=state;
      try {
        if (refresh) {
          const approved=await market.mappings(feed.provider,feed.dataset);
          const next=approved.length<=Math.min(50,feed.maxSymbols) ? approved : [];
          if (next.join(",")!==state.symbols.join(",")) {
            await state.manager?.close();
            state.manager=next.length ? new ConnectionManager(feed.create(next),market,5000) : undefined;
            state.symbols=next;
          }
        }
        await state.manager?.cycle(Date.now());
      } catch {
        console.error("Live reference feed cycle unavailable");
        await market.guard(feed.provider,"feed_processing_error").catch(()=>{});
      }
    }));
  };
  const timer=setInterval(()=>{
    if (pending) return;
    pending=cycle().finally(()=>{pending=undefined;});
  },250);
  return async()=>{clearInterval(timer);await pending;await Promise.all(states.map(state=>state.manager?.close()));};
}

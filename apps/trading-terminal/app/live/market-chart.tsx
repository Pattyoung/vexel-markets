"use client";
import { useEffect,useRef } from "react";
import { CandlestickSeries,ColorType,createChart,type UTCTimestamp } from "lightweight-charts";

export type Bar={time:string;open:string;high:string;low:string;close:string};
export function MarketChart({bars}:{bars:Bar[]}){
  const element=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if (!element.current || !bars.length) return;
    const chart=createChart(element.current,{autoSize:true,
      layout:{background:{type:ColorType.Solid,color:"#162425"},textColor:"#bdd3cc",attributionLogo:true},
      timeScale:{timeVisible:true,secondsVisible:false}});
    chart.addSeries(CandlestickSeries,{upColor:"#74d3ae",downColor:"#f38ca1"}).setData(bars.map(bar=>({
      time:Number(bar.time) as UTCTimestamp,open:Number(bar.open),high:Number(bar.high),low:Number(bar.low),close:Number(bar.close),
    })));
    chart.timeScale().fitContent();
    return ()=>chart.remove();
  },[bars]);
  return bars.length ? <div aria-label="Staging quote chart" className="price-chart" ref={element} /> : <p>Price history unavailable.</p>;
}

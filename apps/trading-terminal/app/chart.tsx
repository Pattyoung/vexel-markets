"use client";

import { useEffect, useRef, useState } from "react";
import { CandlestickSeries, ColorType, LineSeries, createChart, type UTCTimestamp } from "lightweight-charts";
import { State } from "@vexel/ui";

export const timeframes = ["1m", "5m", "15m", "1h", "4h", "1D"] as const;
export type Timeframe = typeof timeframes[number];
const timeStep: Record<Timeframe, number> = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1D": 86400 };

function fixtureCandles(anchor: string, timeframe: Timeframe) {
  // Floating point is confined to synthetic chart visualization.
  const base = Number(anchor);
  const tick = anchor.split(".")[1].length === 3 ? .001 : .00001;
  return Array.from({ length: 52 }, (_, i) => {
    const time = (1764144000 - (51 - i) * timeStep[timeframe]) as UTCTimestamp;
    const open = base + (Math.sin(i * .23) * 20 + i * .43 - 20) * tick;
    const close = open + (Math.sin(i * .91) * 8) * tick;
    return { time, open, close, high: Math.max(open, close) + 4 * tick, low: Math.min(open, close) - 4 * tick };
  });
}

export function Chart({ anchor, timeframe, average, trendline, drawing }: { anchor: string; timeframe: Timeframe; average: boolean; trendline: boolean; drawing: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const candles = fixtureCandles(anchor, timeframe);
  const last = candles.at(-1)!;
  const digits = anchor.split(".")[1].length;

  useEffect(() => {
    if (!container.current) return;
    let chart: ReturnType<typeof createChart> | undefined;
    try {
      chart = createChart(container.current, {
        autoSize: true,
        layout: { background: { type: ColorType.Solid, color: "#162425" }, textColor: "#a6b9b3", attributionLogo: true },
        grid: { vertLines: { color: "#263b38" }, horzLines: { color: "#263b38" } },
        timeScale: { timeVisible: timeframe !== "1D", secondsVisible: false },
      });
      const series = chart.addSeries(CandlestickSeries, {
        upColor: "#74d3ae", downColor: "#f38ca1", wickUpColor: "#74d3ae", wickDownColor: "#f38ca1", borderVisible: false,
        priceFormat: { type: "price", precision: digits, minMove: 10 ** -digits },
      });
      const bars = fixtureCandles(anchor, timeframe);
      series.setData(bars);
      if (average) chart.addSeries(LineSeries, { color: "#9fc9f5", lineWidth: 1, priceLineVisible: false, lastValueVisible: false }).setData(bars.map((bar, i) => {
        const recent = bars.slice(Math.max(0, i - 6), i + 1);
        return { time: bar.time, value: recent.reduce((sum, item) => sum + item.close, 0) / recent.length };
      }));
      if (trendline) chart.addSeries(LineSeries, { color: "#edc28d", lineWidth: 2, priceLineVisible: false, lastValueVisible: false }).setData([bars[9], bars[38]].map(bar => ({ time: bar.time, value: bar.low })));
      if (drawing) {
        const drawingSeries = chart.addSeries(LineSeries, { color: "#edc28d", lineWidth: 2, priceLineVisible: false, lastValueVisible: false });
        let points: { time: UTCTimestamp; value: number }[] = [];
        chart.subscribeClick(event => {
          if (!event.point || typeof event.time !== "number") return;
          const price = series.coordinateToPrice(event.point.y);
          if (price === null) return;
          if (points.length === 2) points = [];
          if (points.some(point => point.time === event.time)) return;
          points.push({ time: event.time as UTCTimestamp, value: price });
          drawingSeries.setData([...points].sort((left, right) => left.time - right.time));
        });
      }
      chart.timeScale().fitContent();
    } catch {
      chart?.remove();
      setFailed(true);
      return;
    }
    return () => chart?.remove();
  }, [anchor, timeframe, average, trendline, digits, drawing]);

  return <>
    {failed && <State title="Chart unavailable" error />}
    {drawing && <p className="fine">Select two different times on the chart to place a trendline.</p>}
    <div ref={container} className="price-chart" aria-label="Interactive synthetic candlestick chart" />
    <p className="fine">Latest synthetic candle · O {last.open.toFixed(digits)} · H {last.high.toFixed(digits)} · L {last.low.toFixed(digits)} · C {last.close.toFixed(digits)}</p>
    <p className="fine">TradingView Lightweight Charts™ · Copyright (с) 2025 <a href="https://www.tradingview.com/">TradingView, Inc.</a></p>
  </>;
}

"use client";

import { useRef, useState, type FormEvent } from "react";
import { DEMO_ACCOUNT, FIXTURE_QUOTES, type DemoCommand, type DemoOrderOutcome, type Side } from "@vexel/contracts";
import { Button, DataTable, Metrics, Panel, State } from "@vexel/ui";
import { createDemoExecutionService, type DemoExecutionService, type DemoPosition } from "../lib/demo-service";
import { Chart, timeframes, type Timeframe } from "./chart";

type View = "Open positions" | "Pending orders" | "Closed trades" | "Trade history";
const views: View[] = ["Open positions", "Pending orders", "Closed trades", "Trade history"];

export function Terminal({ adapter }: { adapter?: DemoExecutionService }) {
  const [mock] = useState(createDemoExecutionService);
  const service = adapter ?? mock;
  const [quote, setQuote] = useState<(typeof FIXTURE_QUOTES)[number]>(FIXTURE_QUOTES[0]);
  const [timeframe, setTimeframe] = useState<Timeframe>("15m");
  const [average, setAverage] = useState(false);
  const [trendline, setTrendline] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [side, setSide] = useState<Side>("Buy");
  const [kind, setKind] = useState("Market");
  const [quantity, setQuantity] = useState("");
  const [view, setView] = useState<View>("Open positions");
  const [review, setReview] = useState<DemoCommand>();
  const [unknown, setUnknown] = useState<DemoCommand>();
  const [outcome, setOutcome] = useState<DemoOrderOutcome>();
  const [busy, setBusy] = useState(false);
  const [snapshot, setSnapshot] = useState(() => service.snapshot());
  const requestInFlight = useRef(false);

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (quote.state !== "available" || kind !== "Market" || busy || unknown) return;
    setOutcome(undefined);
    setReview({ accountId: DEMO_ACCOUNT, instrument: quote.instrument, side, quantity, quoteId: quote.id, key: crypto.randomUUID() });
  }

  function prepareClose(position: DemoPosition) {
    const matching = FIXTURE_QUOTES.find(price => price.instrument === position.instrument && price.state === "available");
    if (!matching || busy || unknown) return;
    setOutcome(undefined);
    setReview({ accountId: DEMO_ACCOUNT, instrument: position.instrument, side: position.side === "Buy" ? "Sell" : "Buy", quantity: position.quantity, quoteId: matching.id, key: crypto.randomUUID(), positionId: position.id });
  }

  async function resolve(command: DemoCommand, lookup = false) {
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    setBusy(true);
    setReview(undefined);
    try {
      const result = lookup ? await service.lookup(command.key) : await service.submit(command);
      if (!result) {
        setUnknown(command);
        return;
      }
      setOutcome(result);
      setUnknown(undefined);
      if (result.status === "filled") {
        setSnapshot(service.snapshot());
        setView(result.effect === "closed" ? "Closed trades" : "Open positions");
      }
    } catch {
      setUnknown(command);
    } finally {
      setBusy(false);
      requestInFlight.current = false;
    }
  }

  function changeQuote(candidate: typeof quote) {
    setQuote(candidate);
    setReview(undefined);
    setOutcome(undefined);
    setTrendline(false);
    setDrawing(false);
  }

  const positions = snapshot.positions.filter(position => !position.closed);
  const closed = snapshot.fills.filter(fill => fill.effect === "closed");
  const reviewQuote = review && FIXTURE_QUOTES.find(candidate => candidate.id === review.quoteId);

  return <div className="stack">
    <div className="ticket-heading"><div><h1>Trading terminal</h1><p className="lead">Synthetic test fixtures · Orders stay in this browser session</p></div><span className="badge">DEMO · {DEMO_ACCOUNT}</span></div>
    <Metrics values={[["Balance fixture", "USD 10,000.00"], ["Equity", "Unavailable"], ["Used margin", "Unavailable"], ["Free margin", "Unavailable"], ["Margin level", "Unavailable"]]} />
    <div className="trading-grid">
      <Panel title="Market watch"><div className="watch-list" aria-label="Currency pairs">{FIXTURE_QUOTES.map(candidate => <Button key={candidate.instrument} variant="outline" aria-pressed={quote.id === candidate.id} onClick={() => changeQuote(candidate)}><span>{candidate.instrument}</span><span className={candidate.change.startsWith("+") ? "positive" : "negative"}>{candidate.change}</span></Button>)}</div></Panel>
      <Panel className="chart-panel">
        <div className="ticket-heading"><div><h2>{quote.instrument}</h2><p className="fine">DEMO · {quote.state === "available" ? "Available in fixture" : quote.state} · {quote.id}</p></div><div className="quote-values"><span>Bid <strong>{quote.bid}</strong></span><span>Ask <strong>{quote.ask}</strong></span></div></div>
        <div className="flow chart-tools" aria-label="Chart controls">
          {timeframes.map(frame => <Button key={frame} variant="ghost" aria-pressed={timeframe === frame} onClick={() => setTimeframe(frame)}>{frame}</Button>)}
          <Button variant="outline" aria-pressed={average} onClick={() => setAverage(value => !value)}>Moving average</Button>
          <Button variant="outline" aria-pressed={drawing} onClick={() => setDrawing(value => !value)}>Draw trendline</Button>
          <Button variant="outline" aria-pressed={trendline} onClick={() => setTrendline(value => !value)}>Sample trendline</Button>
        </div>
        <Chart anchor={quote.bid} timeframe={timeframe} average={average} trendline={trendline} drawing={drawing} />
      </Panel>
      <Panel title="Order ticket">
        <form className="stack" onSubmit={prepare}>
          <div className="flow" aria-label="Order side">{(["Sell", "Buy"] as const).map(value => <Button key={value} type="button" variant="outline" className={value === "Buy" ? "positive" : "negative"} aria-pressed={side === value} onClick={() => { setSide(value); setReview(undefined); }}>{value}</Button>)}</div>
          <label className="field">Order type<select value={kind} onChange={event => { setKind(event.target.value); setReview(undefined); }}><option>Market</option><option>Pending</option></select></label>
          <label className="field">Quantity (base units)<input required inputMode="numeric" pattern="[1-9][0-9]{0,11}" title="Enter a positive whole number of up to 12 digits" value={quantity} onChange={event => { setQuantity(event.target.value); setReview(undefined); }} /></label>
          {kind === "Pending" && <label className="field">Trigger price<input disabled placeholder="Rules pending approval" /></label>}
          <div className="protection-fields"><label className="field">Stop-loss<input disabled placeholder="Unavailable in demo" /></label><label className="field">Take-profit<input disabled placeholder="Unavailable in demo" /></label></div>
          {quote.state !== "available" && <p className="notice">Orders are unavailable for this fixture quote.</p>}
          {kind === "Pending" && <p className="notice">Pending orders require approved trading rules.</p>}
          <Button type="submit" disabled={quote.state !== "available" || kind !== "Market" || busy || Boolean(unknown)}>Review order</Button>
        </form>
      </Panel>
    </div>
    {review && reviewQuote && <Panel title={review.positionId ? "Review demo close" : "Review demo order"}>
      <div className="stack"><p>{review.side} {review.quantity} {review.instrument.split("/")[0]} at the fixture {review.side === "Buy" ? "ask" : "bid"} of {review.side === "Buy" ? reviewQuote.ask : reviewQuote.bid}.</p><div className="flow">
        <Button onClick={() => void resolve(review)}>Confirm demo order</Button><Button variant="outline" onClick={() => setReview(undefined)}>Cancel review</Button>
      </div></div>
    </Panel>}
    {busy && <State title="Waiting for mock execution confirmation" loading />}
    {unknown && !busy && <State title="Order outcome unknown" error><p>Check the original request before submitting another order.</p><div className="flow"><Button onClick={() => void resolve(unknown, true)}>Check status</Button><Button variant="outline" onClick={() => void resolve(unknown)}>Retry same request</Button></div></State>}
    {outcome?.status === "rejected" && <State title="Demo order rejected" error>{outcome.reason}</State>}
    {outcome?.status === "filled" && <State title="Demo execution confirmed">{outcome.executionId} · {outcome.price} · {outcome.quoteId}</State>}
    <Panel title="Trading records">
      <div className="flow" aria-label="Trade records">{views.map(value => <Button key={value} variant="ghost" aria-pressed={view === value} onClick={() => setView(value)}>{value}</Button>)}</div>
      <div className="section-gap">
        {view === "Open positions" && <>
          <DataTable name="Open positions" columns={["Position", "Instrument", "Side", "Quantity", "Entry", "Mark", "Floating P&L"]} rows={positions.map(position => [position.id, position.instrument, position.side, position.quantity, position.price, "Unavailable", "Unavailable"])} empty="No open demo positions" />
          {!!positions.length && <div className="flow section-gap">{positions.map(position => <Button key={position.id} variant="outline" disabled={busy || Boolean(unknown)} onClick={() => prepareClose(position)}>Close {position.id}</Button>)}</div>}
        </>}
        {view === "Pending orders" && <State title="No pending demo orders">Pending orders require approved trigger and execution rules.</State>}
        {view === "Closed trades" && <DataTable name="Closed trades" columns={["Position", "Instrument", "Quantity", "Close price", "Execution"]} rows={closed.map(fill => [fill.positionId, fill.instrument, fill.quantity, fill.price, fill.executionId])} empty="No closed demo trades" />}
        {view === "Trade history" && <DataTable name="Trade history" columns={["Order", "Execution", "Quote", "Instrument", "Side", "Quantity", "Price"]} rows={snapshot.fills.map(fill => [fill.orderId, fill.executionId, fill.quoteId, fill.instrument, fill.side, fill.quantity, fill.price])} empty="No confirmed demo executions" />}
      </div>
    </Panel>
  </div>;
}

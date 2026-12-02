"use client";

import { useEffect,useRef,useState,type FormEvent } from "react";
import { MarketChart,type Bar } from "./market-chart";

type Session={accessToken:string;refreshToken?:string;expiresIn:number};

async function stagingAuth<T>(path:string,body:Record<string,string>):Promise<T> {
  const response=await fetch("/api/staging/"+path,{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify(body),cache:"no-store"});
  if (!response.ok) throw new Error("Staging authentication request failed");
  return response.json();
}
type Account={account_id:string;currency:string;eligible:boolean;balance:string;equity:string|null;used_margin:string;free_margin:string|null};
type Price={bid:string;ask:string;provider?:string;validUntil?:string};
type TestQuote=Price & {quoteId:string;instrumentId:string;spread:string;referenceBid:string;referenceAsk:string;priceOrigin:"test_fixture";validUntil:string};
type Instrument={id:string;symbol:string;asset_class:string;reference?:Price|null;indicative?:Price|null;testQuote?:TestQuote|null;
  category?:string;display_name?:string;underlying?:string;trading_status?:string;
  specification?:{contractSize?:string;minLots?:string;maxLots?:string;lotStep?:string;profitCurrency?:string;commissionPerLot?:string;
    version?:string;method?:string;tickValue?:string;minimumStopDistance?:string;orderTypes?:string[];
    baseCurrency?:string;quoteCurrency?:string;marginCurrency?:string;
    financing?:string;financingTerms?:{longRate:string;shortRate:string;currency:string;method:string;timezone:string};
    nextFinancing?:{cutoff:string;days:number};
    tick?:string;sessionFrom?:string;sessionTo?:string}};
type Position={position_id:string;instrument_id:string;remaining:string;margin:string};
type Conversion={sourceAmount:string;sourceCurrency:string;amount:string;currency:string;
  legs:{base:string;quote:string;side:"bid"|"ask";rate:string;inverse:boolean}[]};
type Valuation={actualBalance:string;equity:string|null;usedMargin:string|null;freeMargin:string|null;unrealizedPnl:string|null;marginLevel:string|null;
  accountPortfolio?:{status:string;gross?:string;net?:string;currency?:string};
  productExposure?:{status:string;gross?:string;net?:string;currency?:string};
  pendingMargin?:string;availableMargin?:string|null;
  maintenanceMargin?:string|null;
  currencyExposure?:{currency:string;net:string;gross:string;long:string;short:string}[]|null;
  positions:{positionId:string;pnl:string|null;status:string;originalPnl?:string;profitCurrency?:string;conversion?:Conversion}[];
  lastValid?:{recordedAt:string;equity:string};risk?:{status:string}|null;
  lastLiquidation?:{outcome:{status:string;lots:string};recordedAt:string}|null};
type Order={id:string;decision:string;reason:string};
type Offer={id:string;price:string;decision:string|null;expires_at:string;quote_id:string};
type Transaction={event_id:string;kind:string;amount:string;currency:string};
type History={position_id:string;price:string;delta:string;pnl:string;commission:string;executed_at:string;
  fx_evidence?:{pnl:Conversion;commission:Conversion}};
type Financing={id:string;cutoff:string;posted_at:string|null;evidence:{fx:Conversion;days:number}};
type FinancingEstimate={status:string;reason?:string;amount?:string;currency?:string;pricedAt?:string;
  windows?:{cutoff:string;days:number;rate:string;fx:Conversion}[]};
type Instruction={id:string;kind:string;side:string;instrument_id:string;position_id:string|null;state:string;revision:number;
  terms:Record<string,string>;last_decision:string};
type Snapshot={type:string;environment:"live"|"staging_test";accountId?:string;sequence?:string;accounts:Account[];
  instruments:Instrument[];positions?:Position[];orders?:Order[];requotes?:Offer[];valuation?:Valuation;transactions?:Transaction[];
  history?:History[];instructions?:Instruction[];financing?:Financing[]};

const categories:Record<string,string>={forex:"All forex",forex_major:"Forex majors",forex_minor:"Forex minors",
  forex_exotic:"Forex exotics",metals:"Metals",energies:"Energies",indices:"Indices",stocks:"Stock CFDs",crypto:"Cryptocurrency CFDs"};

function conversionText(evidence:Conversion){
  const rates=evidence.legs.map(leg=>`${leg.base}/${leg.quote} ${leg.side} ${leg.rate}`);
  return `${evidence.sourceAmount} ${evidence.sourceCurrency} → ${evidence.amount} ${evidence.currency}${rates.length ? " · "+rates.join(" · ") : ""}`;
}

const financingReasons:Record<string,string>={
  pricing_or_account_unavailable:"An eligible account and a current executable test quote are required.",
  configuration_unavailable:"Approved financing terms are unavailable for this instrument.",
  invalid_estimate_inputs:"Check the order side and holding period.",
  no_configured_rollover:"No approved rollover is scheduled for the selected holding period.",
  fx_unavailable:"Approved FX evidence is missing or stale.",
};

async function liveRequest<T>(path:string,access?:string,body?:Record<string,string>,key?:string,signal?:AbortSignal):Promise<T>{
  const response=await fetch("/v1/live/"+path,{cache:"no-store",method:body ? "POST" : "GET",
    headers:{...(access ? {Authorization:"Bearer "+access} : {}),...(body ? {"Content-Type":"application/json"} : {}),
      ...(key ? {"Idempotency-Key":key} : {})},
    body:body ? JSON.stringify(body) : undefined,signal});
  if (!response.ok) throw new Error("Live service request failed");
  return response.json();
}

export function LiveTerminal({sharedStaging=false,initialAccount=""}:{sharedStaging?:boolean;initialAccount?:string}){
  const [session,setSession]=useState<Session>();
  const [resuming,setResuming]=useState(sharedStaging);
  const [snapshot,setSnapshot]=useState<Snapshot>();
  const [accountId,setAccountId]=useState("");
  const [instrumentId,setInstrumentId]=useState("");
  const [connection,setConnection]=useState("Signed out");
  const [message,setMessage]=useState("");
  const [submitting,setSubmitting]=useState(false);
  const [search,setSearch]=useState("");
  const [watchlist,setWatchlist]=useState<string[]>([]);
  const [watchlistOnly,setWatchlistOnly]=useState(false);
  const [category,setCategory]=useState("");
  const [frame,setFrame]=useState("1m");
  const [bars,setBars]=useState<Bar[]>([]);
  const [chartSource,setChartSource]=useState<{classification:string;provider?:string;unobservedIntervals?:number}>();
  const [lots,setLots]=useState("");
  const [side,setSide]=useState("buy");
  const [orderType,setOrderType]=useState("market");
  const [trigger,setTrigger]=useState("");
  const [limit,setLimit]=useState("");
  const [expiry,setExpiry]=useState("");
  const [editing,setEditing]=useState<Instruction>();
  const [protection,setProtection]=useState<Position>();
  const [pinned,setPinned]=useState<TestQuote>();
  type Estimate={status:string;margin?:string;commission?:string;currency?:string;financing?:FinancingEstimate;
    maintenanceMargin?:string|null;
    portfolio?:{pendingMargin:string;projected:{equity:string;usedMargin:string;availableMargin:string}|null}};
  const [estimateResult,setEstimateResult]=useState<{key:string;value?:Estimate;error?:true}>();
  const [estimateRetry,retryEstimate]=useState(0);
  const [holdingDays,setHoldingDays]=useState("");
  const [closing,setClosing]=useState<Position>();
  const pending=useRef<{fingerprint:string;key:string;path:string;body:Record<string,string> }|undefined>(undefined);
  const accounts=snapshot?.accounts ?? [];
  const instruments=snapshot?.instruments ?? [];
  const account=accounts.find(row=>row.account_id===accountId) ?? accounts[0];
  const instrument=instruments.find(row=>row.id===instrumentId) ?? instruments[0];
  const staging=snapshot?.environment==="staging_test";
  const detail=snapshot?.accountId===account?.account_id ? snapshot : undefined;
  const quote=instrument?.testQuote;
  const spec=instrument?.specification;

  useEffect(()=>{
    if (!sharedStaging) return;
    const controller=new AbortController();
    void fetch("/api/staging/session",{cache:"no-store",signal:controller.signal})
      .then(async response=>{if (response.ok) setSession(await response.json());})
      .catch(()=>{}).finally(()=>{if (!controller.signal.aborted) setResuming(false);});
    return ()=>controller.abort();
  },[sharedStaging]);

  useEffect(()=>{
    if (!session) return;
    let active=true,socket:WebSocket|undefined,retry:ReturnType<typeof setTimeout>|undefined;
    let sequence=-1n;
    setConnection("Connecting");
    const connect=()=>{
      const endpoint=new URL("/v1/live/stream",window.location.href);
      endpoint.protocol=window.location.protocol==="https:" ? "wss:" : "ws:";
      socket=new WebSocket(endpoint);
      socket.onopen=()=>socket?.send(JSON.stringify({accessToken:session.accessToken,...(accountId ? {accountId} : {})}));
      socket.onmessage=event=>{
        if (!active) return;
        try {
          const update=JSON.parse(event.data) as Snapshot;
          if (!["live","staging_test"].includes(update.environment) || update.type!=="snapshot") return;
          const next=update.sequence===undefined ? sequence : BigInt(update.sequence);
          if (next<sequence) return;
          sequence=next;
          setSnapshot(update);setConnection("Connected");
          if (!accountId && update.accounts.length) {
            const preferred=update.accounts.find(row=>row.account_id===initialAccount && row.eligible);
            setAccountId((preferred ?? update.accounts.find(row=>row.eligible) ?? update.accounts[0]).account_id);
          }
        } catch {setConnection("Invalid stream update");}
      };
      socket.onclose=event=>{
        if (!active) return;
        setSnapshot(undefined);setConnection(event.code===1008 ? "Session unavailable" : "Stream disconnected");
        if (event.code!==1008) retry=setTimeout(connect,1500);
      };
    };
    connect();
    return ()=>{active=false;socket?.close();clearTimeout(retry);};
  },[session,accountId,initialAccount]);

  useEffect(()=>{
    if (!session) return;
    let active=true;
    const renew=setTimeout(async()=>{
      try {
        const rotateShared=async()=>{
          const response=await fetch("/api/staging/session",{cache:"no-store"});
          const current=response.ok ? await response.json() as Session : undefined;
          return current && current.accessToken!==session.accessToken ? current : stagingAuth<Session>("auth/refresh",{});
        };
        const next=sharedStaging ? await (navigator.locks ? navigator.locks.request("vexel-staging-refresh",rotateShared) : rotateShared()) :
          await liveRequest<Session>("auth/refresh",undefined,{refreshToken:session.refreshToken ?? ""});
        if (active) setSession(next);
      } catch {if (active) {setSession(undefined);setSnapshot(undefined);setConnection("Session expired");}}
    },Math.max(1,session.expiresIn-30)*1000);
    return ()=>{active=false;clearTimeout(renew);};
  },[session,sharedStaging]);

  const selectedInstrument=instrument?.id;
  const displayQuote=quote?.quoteId;
  useEffect(()=>{
    setBars([]);
    setChartSource(undefined);
    if (!session || !selectedInstrument) return;
    let active=true;
    void liveRequest<{bars:Bar[];classification:string;provider?:string;unobservedIntervals?:number}>(
      "charts?instrument="+selectedInstrument+"&frame="+frame,session.accessToken)
      .then(result=>{if(active){setBars(result.bars);setChartSource(result);}}).catch(()=>{});
    return ()=>{active=false;};
  },[staging,session,selectedInstrument,frame,displayQuote]);

  const selectedAccount=account?.account_id;
  const accessToken=session?.accessToken;
  const estimateKey=JSON.stringify([selectedAccount,selectedInstrument,lots,side,holdingDays,displayQuote,Boolean(accessToken),estimateRetry]);
  const currentEstimate=estimateResult?.key===estimateKey ? estimateResult : undefined;
  const estimate=accessToken && displayQuote ? currentEstimate?.value : undefined;
  useEffect(()=>{
    if (!staging || !accessToken || !selectedAccount || !selectedInstrument || !lots || !displayQuote) return;
    const controller=new AbortController();
    const timer=setTimeout(()=>void liveRequest<Estimate>("accounts/"+selectedAccount+"/estimate",accessToken,
      {instrument:selectedInstrument,lots,side,holdingDays},undefined,
      AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]))
      .then(value=>{if(!controller.signal.aborted)setEstimateResult({key:estimateKey,value});})
      .catch(()=>{if(!controller.signal.aborted)setEstimateResult({key:estimateKey,error:true});}),200);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[staging,accessToken,selectedAccount,selectedInstrument,lots,side,holdingDays,displayQuote,estimateKey]);

  async function authenticate(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setSubmitting(true);setMessage("");
    const form=new FormData(event.currentTarget);
    const action=String(form.get("action") ?? "login");
    try {
      const credentials={email:String(form.get("email") ?? ""),password:String(form.get("password") ?? ""),
        token:String(form.get("token") ?? ""),otp:String(form.get("otp") ?? "")};
      const result=sharedStaging ? await stagingAuth<Session>("auth/"+action,credentials) :
        await liveRequest<Session>("auth/"+action,undefined,credentials);
      if (action==="login") setSession(result);
      else setMessage(action==="verify" || action==="reset-confirm" ? "Confirmed. You can sign in." : "Check your email if the request applies to your account.");
    } catch {setMessage("The request could not be completed. Check your details and try again.");}
    finally {setSubmitting(false);}
  }

  async function submit(resource:string,body:Record<string,string>){
    if (!staging || !account?.eligible || !session || submitting) return;
    const path="accounts/"+account.account_id+"/"+resource;
    const fingerprint=path+JSON.stringify(body);
    if (pending.current && pending.current.fingerprint!==fingerprint) {
      setMessage("A previous request is unconfirmed. Retry that request first.");return;
    }
    pending.current??={fingerprint,key:window.crypto.randomUUID(),path,body};
    await sendPending();
  }

  async function sendPending(){
    const request=pending.current;
    if (!session || !request || submitting) return;
    setSubmitting(true);setMessage("");
    try {
      const result=await liveRequest<{status:string;reason?:string}>(request.path,session.accessToken,request.body,request.key);
      pending.current=undefined;
      setMessage(result.status==="filled" ? "Staging fill committed" : result.status==="requote" ? "Review the new test quote" :
        (result.reason ?? result.status).replaceAll("_"," "));
      if (result.status==="filled" || result.status==="requote") {setClosing(undefined);setPinned(undefined);}
      if (result.status==="working") {setEditing(undefined);setProtection(undefined);}
    } catch {setMessage("Order outcome unconfirmed. Retry the same request to recover its result.");}
    finally {setSubmitting(false);}
  }

  async function logout(){
    if (!session) return;
    try {if (sharedStaging) await stagingAuth("auth/logout",{});else await liveRequest("auth/logout",session.accessToken,{});}
    catch {setMessage("The server could not confirm logout. Local credentials have been cleared.");}
    finally {setSession(undefined);setAccountId("");setSnapshot(undefined);setPinned(undefined);setClosing(undefined);pending.current=undefined;setConnection("Signed out");}
  }

  const visible=instruments.filter(row=>(!category || row.asset_class===category || row.category===category)
    && (!watchlistOnly || watchlist.includes(row.id))
    && [row.symbol,row.display_name,row.underlying].some(value=>value?.toLowerCase().includes(search.trim().toLowerCase())));
  const orderQuote=pinned ?? quote;
  const valuation=detail?.valuation;
  return <section className="terminal-main space-y-4">
    <h1>Live account terminal</h1>
    {sharedStaging && <a className="action" href={"http://localhost:3101/staging"+(account ? "?account="+account.account_id : "")}>Return to staging portal</a>}
    <p role="status">{connection}</p>
    <p>{staging ? "Isolated staging · Test fixtures · No real money" : "Trading unavailable. Displayed reference and indicative prices are read-only."}</p>
    {resuming ? <p>Checking staging session…</p> : !session ? <form onSubmit={authenticate} className="panel grid max-w-lg gap-3 p-4">
      <label>Action <select name="action" defaultValue="login"><option value="login">Sign in</option><option value="register">Register</option>
        <option value="verify">Verify email</option><option value="reset">Request password reset</option><option value="reset-confirm">Set new password</option></select></label>
      <label>Email <input name="email" type="email" autoComplete="username" /></label>
      <label>Password <input name="password" type="password" autoComplete="current-password" /></label>
      <label>Authenticator code <input name="otp" autoComplete="one-time-code" inputMode="numeric" /></label>
      <label>Verification or reset token <input name="token" autoComplete="off" /></label>
      <button className="action" disabled={submitting}>Continue</button>
    </form> : <>
      <button className="action" onClick={()=>void logout()}>Sign out</button>
      <section className="panel p-4">
        <h2>Accounts</h2>
        {account ? <>
          <label>Trading account <select value={account.account_id} onChange={event=>{setAccountId(event.target.value);setPinned(undefined);setClosing(undefined);}}>
            {accounts.map(row=><option value={row.account_id} key={row.account_id}>{row.currency} · {row.account_id.slice(-8)}</option>)}
          </select></label>
          <p>Balance {valuation?.actualBalance ?? account.balance} {account.currency} · Equity {valuation ? valuation.equity ?? "Unavailable" : account.equity ?? "Unavailable"}
            {" · "}Used margin {valuation ? valuation.usedMargin ?? "Unavailable" : account.used_margin} · Free margin {valuation ? valuation.freeMargin ?? "Unavailable" : account.free_margin ?? "Unavailable"}</p>
          {valuation && <p>Pending margin {valuation.pendingMargin ?? "Unavailable"}
            {" · "}Available margin {valuation.availableMargin ?? "Unavailable"}</p>}
          {valuation && <p>Maintenance margin {valuation.maintenanceMargin ?? "Unavailable"}</p>}
          <p>Floating P&L {valuation?.unrealizedPnl ?? "Unavailable"} · Margin level {valuation?.marginLevel ? valuation.marginLevel+"%" : "Unavailable"}</p>
          {valuation?.risk && valuation.risk.status!=="healthy" && <p>Risk status {valuation.risk.status.replaceAll("_"," ")}</p>}
          {valuation?.accountPortfolio && valuation.accountPortfolio.status!=="unconfigured" && <p>
            Portfolio risk {valuation.accountPortfolio.status.replaceAll("_"," ")}
            {" · "}Gross {valuation.accountPortfolio.gross ?? "Unavailable"}
            {" · "}Net {valuation.accountPortfolio.net ?? "Unavailable"} {valuation.accountPortfolio.currency}
          </p>}
          {valuation?.productExposure && <p>Product exposure · Gross {valuation.productExposure.gross ?? "Unavailable"} ·
            Net {valuation.productExposure.net ?? "Unavailable"} {valuation.productExposure.currency} ·
            {" "}{valuation.productExposure.status.replaceAll("_"," ")}</p>}
          {valuation?.lastLiquidation && <p>Last test liquidation {valuation.lastLiquidation.outcome.status} · {valuation.lastLiquidation.outcome.lots} lots</p>}
          {valuation?.lastValid && <p>Last recorded equity {valuation.lastValid.equity} · Historical at {new Date(valuation.lastValid.recordedAt).toLocaleTimeString()}</p>}
        </> : <p>No live accounts are available.</p>}
      </section>
      <div className="trading-grid">
        <section className="panel space-y-3 p-4">
          <h2>Instrument catalogue</h2>
          <label>Search instruments <input value={search} onChange={event=>setSearch(event.target.value)} /></label>
          <label>Asset class <select value={category} onChange={event=>setCategory(event.target.value)}>
            <option value="">All asset classes</option>{Object.entries(categories).map(([key,label])=><option key={key} value={key}>{label}</option>)}
          </select></label>
          <label><input type="checkbox" checked={watchlistOnly} onChange={event=>setWatchlistOnly(event.target.checked)} /> Watchlist only</label>
          {!visible.length && <p>No matching instruments.</p>}
          <div className="watch-list">{visible.map(item=><button className="action" key={item.id} aria-pressed={instrument?.id===item.id}
            onClick={()=>{setInstrumentId(item.id);setPinned(undefined);setClosing(undefined);}}>
            {item.symbol} <span>{item.testQuote ? item.testQuote.bid+" / "+item.testQuote.ask : item.reference?.bid ?? "Unavailable"}</span>
          </button>)}</div>
        </section>
        <section className="panel space-y-3 p-4">
          <h2>{instrument?.symbol ?? "Market"} chart</h2>
          {instrument && <div>
            <p>{instrument.display_name ?? instrument.symbol}{instrument.underlying ? " · "+instrument.underlying : ""}</p>
            <button className="action" aria-pressed={watchlist.includes(instrument.id)} onClick={()=>
              setWatchlist(current=>current.includes(instrument.id) ? current.filter(id=>id!==instrument.id) : [...current,instrument.id])}>
              {watchlist.includes(instrument.id) ? "Remove from watchlist" : "Add to watchlist"}
            </button>
            {instrument.trading_status==="specification_required" && <p>Catalogue reference only. Trading specifications await approval.</p>}
            {instrument.trading_status==="market_closed" && <p>The approved trading session is closed.</p>}
          </div>}
          <label>Timeframe <select value={frame} onChange={event=>setFrame(event.target.value)}>
            {["1m","5m","15m","1h"].map(item=><option key={item}>{item}</option>)}
          </select></label>
          <MarketChart bars={bars} />
          {staging && bars.length>0 && <p>Chart source · Isolated staging quote fixtures</p>}
          {chartSource?.classification==="historical_reference" && bars.length>0 &&
            <p>Historical reference bid · {chartSource.provider} · {chartSource.unobservedIntervals ?? 0} unobserved intervals</p>}
          {instrument?.reference && <p>Reference {instrument.reference.bid} / {instrument.reference.ask} · {instrument.reference.provider}</p>}
          {instrument?.indicative && <p>Indicative {instrument.indicative.bid} / {instrument.indicative.ask}</p>}
          {quote ? <p>Test executable {quote.bid} / {quote.ask} · Spread {quote.spread} · {quote.provider} · Valid until {new Date(quote.validUntil).toLocaleTimeString()}</p> :
            <p>Executable price unavailable.</p>}
        </section>
        <section className="panel grid content-start gap-3 p-4">
          <h2>Order ticket</h2>
          {spec && <p>Contract {spec.contractSize ?? "Unavailable"} · Tick {spec.tick ?? "Unavailable"} · Volume {spec.minLots}–{spec.maxLots}, step {spec.lotStep}</p>}
          {spec?.tickValue && <p>Tick value {spec.tickValue} {spec.profitCurrency}</p>}
          {spec?.minimumStopDistance && <p>Minimum stop distance {spec.minimumStopDistance}</p>}
          {staging && <>
            <label>Side <select value={side} onChange={event=>setSide(event.target.value)}><option value="buy">Buy</option><option value="sell">Sell</option></select></label>
            <label>Volume (lots) <input value={lots} inputMode="decimal" onChange={event=>setLots(event.target.value)} /></label>
            <label>Order type <select value={orderType} disabled={Boolean(editing)} onChange={event=>setOrderType(event.target.value)}>
              <option value="market">Market</option><option value="limit">Limit</option><option value="stop">Stop</option>
              <option value="stop_limit">Stop-limit</option>
            </select></label>
            {(orderType==="stop" || orderType==="stop_limit") && <label>Trigger price <input inputMode="decimal" value={trigger} onChange={event=>setTrigger(event.target.value)} /></label>}
            {(orderType==="limit" || orderType==="stop_limit") && <label>Limit price <input inputMode="decimal" value={limit} onChange={event=>setLimit(event.target.value)} /></label>}
            {orderType!=="market" && <label>Expires at <input type="datetime-local" value={expiry} onChange={event=>setExpiry(event.target.value)} /></label>}
            <p>Financing {spec?.financing ?? "Unavailable"}</p>
            {orderType!=="market" && <button className="action" disabled={!account?.eligible || !instrument || !quote || estimate?.status!=="estimated" || submitting}
              onClick={()=>{if(instrument)void submit("instructions",{action:editing ? "amend" : "place",kind:orderType,instrument:instrument.id,side,lots,
                trigger,limit,expiresAt:expiry ? new Date(expiry).toISOString() : "",
                ...(editing ? {id:editing.id,revision:String(editing.revision)} : {})});}}>
              {editing ? "Save pending amendment" : "Place test pending order"}</button>}
            {editing && <button className="action" onClick={()=>setEditing(undefined)}>Discard amendment</button>}
            {orderType==="market" && <>
            <button className="action" disabled={!quote} onClick={()=>{if (quote) setPinned(quote);}}>Use displayed test quote</button>
            {pinned && <p>Requested test quote {pinned.bid} / {pinned.ask}</p>}
            {estimate?.status==="invalid_volume" && <p role="alert">Volume is outside the instrument limits or increment.</p>}
            {estimate?.status==="estimated" && <p>Estimated margin {estimate.margin} {estimate.currency} · Commission {estimate.commission}</p>}
            {estimate?.maintenanceMargin!=null && <p>Estimated maintenance margin {estimate.maintenanceMargin} {estimate.currency}</p>}
            {estimate?.portfolio && (estimate.portfolio.projected ? <p>Projected equity {estimate.portfolio.projected.equity}
              {" · "}Used margin {estimate.portfolio.projected.usedMargin} · Available margin {estimate.portfolio.projected.availableMargin}</p>
              : <p>Projected portfolio valuation unavailable</p>)}
            {spec?.financingTerms && <p>Financing rates · Long {spec.financingTerms.longRate} · Short {spec.financingTerms.shortRate}
              {" · "}{spec.financingTerms.currency} · {spec.financingTerms.method.replaceAll("_"," ")} · {spec.financingTerms.timezone}</p>}
            {spec?.nextFinancing && <p>Next rollover {new Date(spec.nextFinancing.cutoff).toISOString()}
              {" · "}{spec.nextFinancing.days} chargeable days</p>}
            {spec?.financingTerms && <>
              <label>Estimated holding period
                <select value={holdingDays} onChange={event=>setHoldingDays(event.target.value)}>
                  <option value="">Next configured rollover</option>
                  <option value="1">24 hours</option>
                  <option value="7">7 days</option>
                  <option value="30">30 days</option>
                </select>
              </label>
            </>}
            <div aria-label="Financing estimate" aria-live="polite">
              {!spec ? <p>Financing estimate unavailable. Approved instrument terms are required.</p>
                : spec.financing==="none" ? <p>Financing does not apply under this instrument specification.</p>
                : !displayQuote || !account?.eligible ? <p>Financing estimate unavailable. {financingReasons.pricing_or_account_unavailable}</p>
                : !lots ? <p>Enter volume to estimate financing.</p>
                : currentEstimate?.error ? <><p>Financing estimate could not be loaded.</p>
                  <button type="button" className="action" onClick={()=>retryEstimate(attempt=>attempt+1)}>Retry estimate</button></>
                : !currentEstimate ? <p>Calculating financing estimate…</p>
                : estimate?.financing?.status==="estimated"
                  ? <div><p>Estimated financing {estimate.financing.amount} {estimate.financing.currency} across configured rollovers</p>
                      <p>{estimate.financing.amount?.startsWith("-") ? "Estimated charge" : estimate.financing.amount==="0" ? "Estimated net zero" : "Estimated credit"} · Rates as of {estimate.financing.pricedAt ? new Date(estimate.financing.pricedAt).toISOString() : "unavailable"}</p>
                      {estimate.financing.windows?.map(window=><p key={window.cutoff}>{new Date(window.cutoff).toISOString()}
                        {" · Rate "}{window.rate} · {window.days} chargeable days · {conversionText(window.fx)}</p>)}</div>
                  : <p>Financing estimate unavailable. {estimate?.status==="invalid_volume" ? "Enter a valid instrument volume."
                    : financingReasons[estimate?.financing?.reason ?? ""] ?? "Approved financing terms could not be resolved."}</p>}
            </div>
            <button className="action" disabled={!account?.eligible || !orderQuote || estimate?.status!=="estimated" || submitting}
              onClick={()=>{if(orderQuote)void submit("orders",{type:"market",side,lots,instrument:orderQuote.instrumentId,quote:orderQuote.quoteId,
                price:side==="buy" ? orderQuote.ask : orderQuote.bid});}}>Submit test market order</button>
            </>}
          </>}
        </section>
      </div>
      <section className="panel space-y-3 p-4">
        <h2>Open positions</h2>
        {!detail?.positions?.length && <p>No open positions are available.</p>}
        {detail?.positions?.map(position=>{
          const mark=valuation?.positions.find(row=>row.positionId===position.position_id);
          return <div key={position.position_id}>
          {instruments.find(row=>row.id===position.instrument_id)?.symbol ?? position.instrument_id} · {position.remaining} lots · Margin {position.margin}
          {" · "}P&L {mark?.conversion ? conversionText(mark.conversion) : mark?.pnl ?? "Unavailable"}
          {mark?.status==="fx_unavailable" && <p>FX unavailable · Original P&L {mark.originalPnl} {mark.profitCurrency}</p>}
          {staging && <button className="action" onClick={()=>{setClosing(position);setLots(position.remaining.replace(/^-/,""));setPinned(undefined);}}>Close position</button>}
          {staging && <button className="action" onClick={()=>setProtection(position)}>Position protection</button>}
        </div>;})}
        {closing && <form onSubmit={event=>{
          event.preventDefault();
          const mark=instruments.find(row=>row.id===closing.instrument_id)?.testQuote;
          const closeSide=closing.remaining.startsWith("-") ? "buy" : "sell";
          if(mark)void submit("close",{side:closeSide,lots,positionId:closing.position_id,instrument:closing.instrument_id,
            quote:mark.quoteId,price:closeSide==="buy" ? mark.ask : mark.bid});
        }}><p>Closing {closing.remaining} lots</p><label>Close volume <input value={lots} onChange={event=>setLots(event.target.value)} inputMode="decimal" /></label>
          <button className="action" disabled={submitting || !instruments.some(row=>row.id===closing.instrument_id && row.testQuote)}>Confirm test close</button>
          <button className="action" type="button" onClick={()=>setClosing(undefined)}>Cancel close</button>
        </form>}
        {protection && (() => {
          const current=detail?.instructions?.find(row=>row.position_id===protection.position_id && row.state==="working");
          return <form key={protection.position_id+String(current?.revision)} onSubmit={event=>{
            event.preventDefault();
            const fields=new FormData(event.currentTarget);
            void submit("instructions",{action:current ? "amend" : "place",kind:"protection",positionId:protection.position_id,
              instrument:protection.instrument_id,stopLoss:String(fields.get("stopLoss") ?? ""),takeProfit:String(fields.get("takeProfit") ?? ""),
              trail:String(fields.get("trail") ?? ""),...(current ? {id:current.id,revision:String(current.revision)} : {})});
          }}>
            <label>Stop loss <input name="stopLoss" inputMode="decimal" defaultValue={current?.terms.stopLoss} /></label>
            <label>Take profit <input name="takeProfit" inputMode="decimal" defaultValue={current?.terms.takeProfit} /></label>
            <label>Trailing distance <input name="trail" inputMode="decimal" defaultValue={current?.terms.trail} /></label>
            <button className="action" disabled={submitting}>Save test protection</button>
            {current && <button className="action" type="button" disabled={submitting}
              onClick={()=>{void submit("instructions",{action:"cancel",id:current.id,revision:String(current.revision)});setProtection(undefined);}}>Remove protection</button>}
          </form>;
        })()}
      </section>
      <div className="grid gap-3 lg:grid-cols-2">
        {staging && <section className="panel p-4"><h2>Pending and protective instructions</h2>
          {detail?.instructions?.map(row=><div key={row.id}>{row.kind.replaceAll("_"," ")} · {row.side} · {row.state} · {row.last_decision?.replaceAll("_"," ")}
            {row.state==="working" && row.kind!=="protection" && <button className="action" onClick={()=>{
              setEditing(row);setInstrumentId(row.instrument_id);setOrderType(row.kind);setSide(row.side);
              setLots(row.terms.lots ?? "");setTrigger(row.terms.trigger ?? "");setLimit(row.terms.limit ?? "");setExpiry("");
            }}>Amend pending order</button>}
            {["working","armed"].includes(row.state) && <button className="action" disabled={submitting}
              onClick={()=>void submit("instructions",{action:"cancel",id:row.id,revision:String(row.revision)})}>Cancel instruction</button>}
          </div>)}</section>}
        <section className="panel p-4"><h2>Requotes</h2>
          {detail?.requotes?.map(offer=><div key={offer.id}>Test price {offer.price} · {offer.decision ?? "Awaiting response"}
            {!offer.decision && staging && <>
              <button className="action" disabled={submitting || Date.parse(offer.expires_at)<=Date.now()} onClick={()=>void submit("requotes",{action:"accept",offerId:offer.id})}>Accept test requote</button>
              <button className="action" disabled={submitting} onClick={()=>void submit("requotes",{action:"reject",offerId:offer.id})}>Reject test requote</button>
            </>}</div>)}
        </section>
        <section className="panel p-4"><h2>Orders</h2>{detail?.orders?.map(order=><p key={order.id}>{order.decision} · {order.reason.replaceAll("_"," ")}</p>)}</section>
        <section className="panel p-4"><h2>Execution history</h2>{detail?.history?.map(fill=><div key={fill.position_id+fill.executed_at}>
          <p>{fill.delta} lots at {fill.price} · P&L {fill.fx_evidence ? conversionText(fill.fx_evidence.pnl) : fill.pnl}</p>
          {fill.fx_evidence && <p>Commission {conversionText(fill.fx_evidence.commission)}</p>}
        </div>)}</section>
        <section className="panel p-4"><h2>Account transactions</h2>{detail?.transactions?.map(item=><p key={item.event_id+item.kind}>{item.kind} · {item.amount} {item.currency}</p>)}</section>
        {valuation && <section className="panel p-4"><h2>Position currency exposure</h2>
          {valuation.currencyExposure==null ? <p>Currency exposure unavailable</p> :
            valuation.currencyExposure.map(item=><p key={item.currency}>{item.currency} · Net {item.net} · Gross {item.gross}
              {" · "}Long {item.long} · Short {item.short}</p>)}
          {valuation.currencyExposure?.length===0 && <p>No open currency exposure.</p>}
        </section>}
        {staging && <section className="panel p-4"><h2>Financing history</h2>
          {!detail?.financing?.length && <p>No financing accruals.</p>}
          {detail?.financing?.map(item=><p key={item.id}>{item.posted_at ? "Posted" : "Accrued"} · {new Date(item.cutoff).toISOString()}
            {" · "}{item.evidence.days} chargeable days · {conversionText(item.evidence.fx)}</p>)}
        </section>}
      </div>
    </>}
    {message && <p role="alert">{message}</p>}
    {pending.current && !submitting && <button className="action" onClick={()=>void sendPending()}>Retry unconfirmed request</button>}
  </section>;
}

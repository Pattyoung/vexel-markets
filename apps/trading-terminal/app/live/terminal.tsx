"use client";

import { useEffect,useRef,useState,type FormEvent } from "react";
import { MarketChart,type Bar } from "./market-chart";

type Session={accessToken:string;refreshToken:string;expiresIn:number};
type Account={account_id:string;currency:string;eligible:boolean;balance:string;equity:string|null;used_margin:string;free_margin:string|null};
type Price={bid:string;ask:string;provider?:string;validUntil?:string};
type TestQuote=Price & {quoteId:string;instrumentId:string;spread:string;referenceBid:string;referenceAsk:string;priceOrigin:"test_fixture";validUntil:string};
type Instrument={id:string;symbol:string;asset_class:string;reference?:Price|null;indicative?:Price|null;testQuote?:TestQuote|null;
  specification?:{contractSize?:string;minLots?:string;maxLots?:string;lotStep?:string;profitCurrency?:string;commissionPerLot?:string;
    financing?:string;tick?:string;sessionFrom?:string;sessionTo?:string}};
type Position={position_id:string;instrument_id:string;remaining:string;margin:string};
type Valuation={actualBalance:string;equity:string|null;usedMargin:string;freeMargin:string|null;unrealizedPnl:string|null;marginLevel:string|null;
  positions:{positionId:string;pnl:string|null;status:string}[];lastValid?:{recordedAt:string;equity:string}};
type Order={id:string;decision:string;reason:string};
type Offer={id:string;price:string;decision:string|null;expires_at:string;quote_id:string};
type Transaction={event_id:string;kind:string;amount:string;currency:string};
type History={position_id:string;price:string;delta:string;pnl:string;executed_at:string};
type Snapshot={type:string;environment:"live"|"staging_test";accountId?:string;sequence?:string;accounts:Account[];
  instruments:Instrument[];positions?:Position[];orders?:Order[];requotes?:Offer[];valuation?:Valuation;transactions?:Transaction[];history?:History[]};

const categories:Record<string,string>={forex:"Forex",metals:"Metals",energies:"Energies",indices:"Indices",stocks:"Stock CFDs",crypto:"Cryptocurrency CFDs"};

async function liveRequest<T>(path:string,access?:string,body?:Record<string,string>,key?:string):Promise<T>{
  const response=await fetch("/v1/live/"+path,{cache:"no-store",method:body ? "POST" : "GET",
    headers:{...(access ? {Authorization:"Bearer "+access} : {}),...(body ? {"Content-Type":"application/json"} : {}),
      ...(key ? {"Idempotency-Key":key} : {})},
    body:body ? JSON.stringify(body) : undefined});
  if (!response.ok) throw new Error("Live service request failed");
  return response.json();
}

export function LiveTerminal(){
  const [session,setSession]=useState<Session>();
  const [snapshot,setSnapshot]=useState<Snapshot>();
  const [accountId,setAccountId]=useState("");
  const [instrumentId,setInstrumentId]=useState("");
  const [connection,setConnection]=useState("Signed out");
  const [message,setMessage]=useState("");
  const [submitting,setSubmitting]=useState(false);
  const [search,setSearch]=useState("");
  const [category,setCategory]=useState("");
  const [frame,setFrame]=useState("1m");
  const [bars,setBars]=useState<Bar[]>([]);
  const [lots,setLots]=useState("");
  const [side,setSide]=useState("buy");
  const [pinned,setPinned]=useState<TestQuote>();
  const [estimate,setEstimate]=useState<{status:string;margin?:string;commission?:string;currency?:string}>();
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
          if (!accountId && update.accounts.length) setAccountId(update.accounts[0].account_id);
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
  },[session,accountId]);

  useEffect(()=>{
    if (!session) return;
    let active=true;
    const renew=setTimeout(async()=>{
      try {
        const next=await liveRequest<Session>("auth/refresh",undefined,{refreshToken:session.refreshToken});
        if (active) setSession(next);
      } catch {if (active) {setSession(undefined);setSnapshot(undefined);setConnection("Session expired");}}
    },Math.max(1,session.expiresIn-30)*1000);
    return ()=>{active=false;clearTimeout(renew);};
  },[session]);

  const selectedInstrument=instrument?.id;
  const displayQuote=quote?.quoteId;
  useEffect(()=>{
    setBars([]);
    if (!staging || !session || !selectedInstrument) return;
    let active=true;
    void liveRequest<{bars:Bar[]}>("charts?instrument="+selectedInstrument+"&frame="+frame,session.accessToken)
      .then(result=>{if(active)setBars(result.bars);}).catch(()=>{});
    return ()=>{active=false;};
  },[staging,session,selectedInstrument,frame,displayQuote]);

  const selectedAccount=account?.account_id;
  useEffect(()=>{
    setEstimate(undefined);
    if (!staging || !session || !selectedAccount || !selectedInstrument || !lots) return;
    let active=true;
    const timer=setTimeout(()=>void liveRequest<typeof estimate>("accounts/"+selectedAccount+"/estimate",session.accessToken,
      {instrument:selectedInstrument,lots}).then(result=>{if(active)setEstimate(result);}).catch(()=>{}),200);
    return ()=>{active=false;clearTimeout(timer);};
  },[staging,session,selectedAccount,selectedInstrument,lots,displayQuote]);

  async function authenticate(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setSubmitting(true);setMessage("");
    const form=new FormData(event.currentTarget);
    const action=String(form.get("action") ?? "login");
    try {
      const result=await liveRequest<Session>("auth/"+action,undefined,{email:String(form.get("email") ?? ""),
        password:String(form.get("password") ?? ""),token:String(form.get("token") ?? ""),otp:String(form.get("otp") ?? "")});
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
    } catch {setMessage("Order outcome unconfirmed. Retry the same request to recover its result.");}
    finally {setSubmitting(false);}
  }

  async function logout(){
    if (!session) return;
    try {await liveRequest("auth/logout",session.accessToken,{});}
    catch {setMessage("The server could not confirm logout. Local credentials have been cleared.");}
    finally {setSession(undefined);setAccountId("");setSnapshot(undefined);setPinned(undefined);setClosing(undefined);pending.current=undefined;setConnection("Signed out");}
  }

  const visible=instruments.filter(row=>(!category || row.asset_class===category) && row.symbol.toLowerCase().includes(search.toLowerCase()));
  const orderQuote=pinned ?? quote;
  const valuation=detail?.valuation;
  return <section className="terminal-main space-y-4">
    <h1>Live account terminal</h1>
    <p role="status">{connection}</p>
    <p>{staging ? "Isolated staging · Test fixtures · No real money" : "Trading unavailable. Displayed reference and indicative prices are read-only."}</p>
    {!session ? <form onSubmit={authenticate} className="panel grid max-w-lg gap-3 p-4">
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
            {" · "}Used margin {valuation?.usedMargin ?? account.used_margin} · Free margin {valuation ? valuation.freeMargin ?? "Unavailable" : account.free_margin ?? "Unavailable"}</p>
          <p>Floating P&L {valuation?.unrealizedPnl ?? "Unavailable"} · Margin level {valuation?.marginLevel ? valuation.marginLevel+"%" : "Unavailable"}</p>
          {valuation?.lastValid && <p>Last recorded equity {valuation.lastValid.equity} · Historical at {new Date(valuation.lastValid.recordedAt).toLocaleTimeString()}</p>}
        </> : <p>No live accounts are available.</p>}
      </section>
      <div className="trading-grid">
        <section className="panel space-y-3 p-4">
          <h2>Watchlist</h2>
          <label>Search instruments <input value={search} onChange={event=>setSearch(event.target.value)} /></label>
          <label>Asset class <select value={category} onChange={event=>setCategory(event.target.value)}>
            <option value="">All asset classes</option>{Object.entries(categories).map(([key,label])=><option key={key} value={key}>{label}</option>)}
          </select></label>
          {!visible.length && <p>No matching instruments.</p>}
          <div className="watch-list">{visible.map(item=><button className="action" key={item.id} aria-pressed={instrument?.id===item.id}
            onClick={()=>{setInstrumentId(item.id);setPinned(undefined);setClosing(undefined);}}>
            {item.symbol} <span>{item.testQuote ? item.testQuote.bid+" / "+item.testQuote.ask : item.reference?.bid ?? "Unavailable"}</span>
          </button>)}</div>
        </section>
        <section className="panel space-y-3 p-4">
          <h2>{instrument?.symbol ?? "Market"} chart</h2>
          <label>Timeframe <select value={frame} onChange={event=>setFrame(event.target.value)}>
            {["1m","5m","15m","1h"].map(item=><option key={item}>{item}</option>)}
          </select></label>
          <MarketChart bars={bars} />
          {instrument?.reference && <p>Reference {instrument.reference.bid} / {instrument.reference.ask} · {instrument.reference.provider}</p>}
          {instrument?.indicative && <p>Indicative {instrument.indicative.bid} / {instrument.indicative.ask}</p>}
          {quote ? <p>Test executable {quote.bid} / {quote.ask} · Spread {quote.spread} · {quote.provider} · Valid until {new Date(quote.validUntil).toLocaleTimeString()}</p> :
            <p>Executable price unavailable.</p>}
        </section>
        <section className="panel grid content-start gap-3 p-4">
          <h2>Order ticket</h2>
          {spec && <p>Contract {spec.contractSize ?? "Unavailable"} · Tick {spec.tick ?? "Unavailable"} · Volume {spec.minLots}–{spec.maxLots}, step {spec.lotStep}</p>}
          {staging && <>
            <label>Side <select value={side} onChange={event=>setSide(event.target.value)}><option value="buy">Buy</option><option value="sell">Sell</option></select></label>
            <label>Volume (lots) <input value={lots} inputMode="decimal" onChange={event=>setLots(event.target.value)} /></label>
            <p>Order type Market · Financing {spec?.financing ?? "Unavailable"}</p>
            <button className="action" disabled={!quote} onClick={()=>{if (quote) setPinned(quote);}}>Use displayed test quote</button>
            {pinned && <p>Requested test quote {pinned.bid} / {pinned.ask}</p>}
            {estimate?.status==="invalid_volume" && <p role="alert">Volume is outside the instrument limits or increment.</p>}
            {estimate?.status==="estimated" && <p>Estimated margin {estimate.margin} {estimate.currency} · Commission {estimate.commission}</p>}
            <button className="action" disabled={!account?.eligible || !orderQuote || estimate?.status!=="estimated" || submitting}
              onClick={()=>{if(orderQuote)void submit("orders",{type:"market",side,lots,instrument:orderQuote.instrumentId,quote:orderQuote.quoteId,
                price:side==="buy" ? orderQuote.ask : orderQuote.bid});}}>Submit test market order</button>
          </>}
        </section>
      </div>
      <section className="panel space-y-3 p-4">
        <h2>Open positions</h2>
        {!detail?.positions?.length && <p>No open positions are available.</p>}
        {detail?.positions?.map(position=><div key={position.position_id}>
          {instruments.find(row=>row.id===position.instrument_id)?.symbol ?? position.instrument_id} · {position.remaining} lots · Margin {position.margin}
          {" · "}P&L {valuation?.positions.find(row=>row.positionId===position.position_id)?.pnl ?? "Unavailable"}
          {staging && <button className="action" onClick={()=>{setClosing(position);setLots(position.remaining.replace(/^-/,""));setPinned(undefined);}}>Close position</button>}
        </div>)}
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
      </section>
      <div className="grid gap-3 lg:grid-cols-2">
        <section className="panel p-4"><h2>Requotes</h2>
          {detail?.requotes?.map(offer=><div key={offer.id}>Test price {offer.price} · {offer.decision ?? "Awaiting response"}
            {!offer.decision && staging && <>
              <button className="action" disabled={submitting || Date.parse(offer.expires_at)<=Date.now()} onClick={()=>void submit("requotes",{action:"accept",offerId:offer.id})}>Accept test requote</button>
              <button className="action" disabled={submitting} onClick={()=>void submit("requotes",{action:"reject",offerId:offer.id})}>Reject test requote</button>
            </>}</div>)}
        </section>
        <section className="panel p-4"><h2>Orders</h2>{detail?.orders?.map(order=><p key={order.id}>{order.decision} · {order.reason.replaceAll("_"," ")}</p>)}</section>
        <section className="panel p-4"><h2>Execution history</h2>{detail?.history?.map(fill=><p key={fill.position_id+fill.executed_at}>{fill.delta} lots at {fill.price} · P&L {fill.pnl}</p>)}</section>
        <section className="panel p-4"><h2>Account transactions</h2>{detail?.transactions?.map(item=><p key={item.event_id+item.kind}>{item.kind} · {item.amount} {item.currency}</p>)}</section>
      </div>
    </>}
    {message && <p role="alert">{message}</p>}
    {pending.current && !submitting && <button className="action" onClick={()=>void sendPending()}>Retry unconfirmed request</button>}
  </section>;
}

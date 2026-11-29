"use client";

import { useEffect,useState,type FormEvent } from "react";
type Session={accessToken:string;refreshToken:string;expiresIn:number};
type Account={account_id:string;currency:string;eligible:boolean;balance:string;equity:string|null;used_margin:string;free_margin:string|null};
type Price={bid:string;ask:string;provider?:string;symbol?:string;validUntil?:string};
type Instrument={id:string;symbol:string;reference:Price|null;indicative:Price|null;executable:boolean};
type Position={position_id:string;instrument_id:string;remaining:string;margin:string};

async function liveRequest<T>(path:string,access?:string,body?:Record<string,string>):Promise<T>{
  const response=await fetch("/v1/live/"+path,{cache:"no-store",method:body ? "POST" : "GET",
    headers:{...(access ? {Authorization:"Bearer "+access} : {}),...(body ? {"Content-Type":"application/json"} : {})},
    body:body ? JSON.stringify(body) : undefined});
  if (!response.ok) throw new Error("Live service request failed");
  return response.json();
}

export function LiveTerminal(){
  const [session,setSession]=useState<Session>();
  const [accounts,setAccounts]=useState<Account[]>([]);
  const [instruments,setInstruments]=useState<Instrument[]>([]);
  const [positions,setPositions]=useState<Position[]>([]);
  const [accountId,setAccountId]=useState("");
  const [connection,setConnection]=useState("Signed out");
  const [message,setMessage]=useState("");
  const [submitting,setSubmitting]=useState(false);
  const account=accounts.find(row=>row.account_id===accountId) ?? accounts[0];

  useEffect(()=>{
    if (!session) return;
    let active=true;
    let socket:WebSocket|undefined;
    setConnection("Connecting");
    const load=async()=>{
      try {
        const [owned,catalog]=await Promise.all([
          liveRequest<{accounts:Account[]}>("accounts",session.accessToken),
          liveRequest<{instruments:Instrument[]}>("instruments",session.accessToken)]);
        if (!active) return;
        setAccounts(owned.accounts);setInstruments(catalog.instruments);
        const endpoint=new URL("/v1/live/stream",window.location.href);
        endpoint.protocol=window.location.protocol==="https:" ? "wss:" : "ws:";
        socket=new WebSocket(endpoint);
        socket.onopen=()=>socket?.send(JSON.stringify({accessToken:session.accessToken}));
        socket.onmessage=event=>{
          if (!active) return;
          const update=JSON.parse(event.data);
          if (update.environment!=="live" || update.type!=="snapshot") return;
          setAccounts(update.accounts);setInstruments(update.instruments);setConnection("Connected");
        };
        socket.onclose=()=>{if (active) {setInstruments([]);setConnection("Stream disconnected");}};
      } catch { if (active) {setAccounts([]);setInstruments([]);setConnection("Live service unavailable");} }
    };
    void load();
    const renew=setTimeout(async()=>{
      try {
        const next=await liveRequest<Session>("auth/refresh",undefined,{refreshToken:session.refreshToken});
        if (active) setSession(next);
      } catch { if (active) {setSession(undefined);setAccounts([]);setInstruments([]);setConnection("Session expired");} }
    },Math.max(1,session.expiresIn-30)*1000);
    return ()=>{active=false;socket?.close();clearTimeout(renew);};
  },[session]);

  useEffect(()=>{
    let active=true;
    if (!session || !account) {setPositions([]);return;}
    const load=()=>liveRequest<{rows:Position[]}>("accounts/"+account.account_id+"/positions",session.accessToken)
      .then(value=>{if (active) setPositions(value.rows);}).catch(()=>{if(active) setPositions([]);});
    setPositions([]);
    void load();
    const timer=setInterval(()=>void load(),3000);
    return ()=>{active=false;clearInterval(timer);};
  },[session,account?.account_id]);

  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    setSubmitting(true);setMessage("");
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

  async function logout(){
    if (!session) return;
    try { await liveRequest("auth/logout",session.accessToken,{}); }
    catch {setMessage("The server could not confirm logout. Local credentials have been cleared.");}
    finally {setSession(undefined);setAccounts([]);setPositions([]);setInstruments([]);setConnection("Signed out");}
  }

  return <section className="terminal-main space-y-4">
    <h1>Live account terminal</h1>
    <p role="status">{connection}</p>
    <p>Trading unavailable. Displayed reference and indicative prices are read-only.</p>
    {!session ? <form onSubmit={submit} className="panel grid max-w-lg gap-3 p-4">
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
          <label>Trading account <select value={account.account_id} onChange={event=>setAccountId(event.target.value)}>
            {accounts.map(row=><option value={row.account_id} key={row.account_id}>{row.currency} · {row.account_id.slice(-8)}</option>)}
          </select></label>
          <p>Balance {account.balance} {account.currency} · Equity {account.equity ?? "Unavailable"} · Used margin {account.used_margin} · Free margin {account.free_margin ?? "Unavailable"}</p>
          <p>{account.eligible ? "Account eligibility approved" : "Account eligibility pending or restricted"}</p>
        </> : <p>No live accounts are available.</p>}
      </section>
      <section className="panel p-4">
        <h2>Watchlist</h2>
        {!instruments.length && <p>No authorized market data is available.</p>}
        {instruments.map(instrument=><div key={instrument.id}>
          <strong>{instrument.symbol}</strong>{" "}
          {instrument.reference ? <span>Reference {instrument.reference.bid} / {instrument.reference.ask} · {instrument.reference.provider}</span> : <span>Reference unavailable</span>}
          {instrument.indicative && <span> · Indicative {instrument.indicative.bid} / {instrument.indicative.ask}</span>}
        </div>)}
      </section>
      <section className="panel p-4">
        <h2>Open positions</h2>
        {!positions.length && <p>No open positions are available.</p>}
        {positions.map(position=><p key={position.position_id}>{instruments.find(row=>row.id===position.instrument_id)?.symbol ?? position.instrument_id} · {position.remaining} lots · Margin {position.margin}</p>)}
      </section>
    </>}
    {message && <p role="alert">{message}</p>}
  </section>;
}

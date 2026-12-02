"use client";

import { Button,DataTable,Panel } from "@vexel/ui";
import { useEffect,useState,type FormEvent } from "react";

type Account={account_id:string;currency:string;eligible:boolean;balance:string;equity:string|null;free_margin:string|null;used_margin:string};
type Valuation={actualBalance:string;equity:string|null;usedMargin:string|null;freeMargin:string|null;unrealizedPnl:string|null;marginLevel:string|null};
type RecordRow=Record<string,string>;
type Device={id:string;current:boolean;accessExpires:string;refreshExpires:string};
type Detail={id:string;valuation:Valuation;positions:RecordRow[];pending:RecordRow[];history:RecordRow[];transactions:RecordRow[]};

class StagingError extends Error {
  constructor(readonly status:number){super("Staging request failed");}
}
async function request<T>(path:string,body?:Record<string,string>,signal?:AbortSignal):Promise<T>{
  const response=await fetch("/api/staging/"+path,{method:body?"POST":"GET",cache:"no-store",signal,
    headers:body?{"Content-Type":"application/json"}:undefined,body:body?JSON.stringify(body):undefined});
  if (!response.ok) throw new StagingError(response.status);
  return response.json();
}

const shown=(value:string|null|undefined)=>value ?? "Unavailable";
function Rows({title,values,fields}:{title:string;values:RecordRow[];fields:Record<string,string>}){
  return <Panel title={title}><DataTable name={title} columns={Object.values(fields)}
    rows={values.slice(0,20).map(row=>Object.keys(fields).map(key=>shown(row[key])))} empty="No records for this account" /></Panel>;
}

export function StagingPortal({preferredAccount}:{preferredAccount?:string}) {
  const [accounts,setAccounts]=useState<Account[]>();
  const [selected,setSelected]=useState(preferredAccount ?? "");
  const [detail,setDetail]=useState<Detail>();
  const [devices,setDevices]=useState<Device[]>();
  const [profile,setProfile]=useState<{email:string;verified:boolean}>();
  const [signedOut,setSignedOut]=useState(false);
  const [revision,refresh]=useState(0);
  const [failure,setFailure]=useState("");
  const [notice,setNotice]=useState("");
  const [authenticator,setAuthenticator]=useState("");
  const [busy,setBusy]=useState(false);
  const active=accounts?.find(row=>row.account_id===selected && (row.eligible || !accounts.some(item=>item.eligible)))
    ?? accounts?.find(row=>row.eligible) ?? accounts?.[0];
  const id=active?.account_id;

  useEffect(()=>{
    const controller=new AbortController();
    void Promise.all([
      request<{environment:string;accounts:Account[]}>("accounts",undefined,controller.signal),
      request<{profile:{email:string;verified:boolean}}>("profile",undefined,controller.signal),
    ]).then(([summary,identity])=>{
      if (controller.signal.aborted) return;
      if (summary.environment!=="staging_test") throw new Error("Unexpected account environment");
      setAccounts(summary.accounts);setProfile(identity.profile);setSignedOut(false);setFailure("");
    }).catch(error=>{
      if (controller.signal.aborted) return;
      setAccounts(undefined);setProfile(undefined);setDetail(undefined);setDevices(undefined);
      setSignedOut(error instanceof StagingError && error.status===401);
      setFailure(error instanceof StagingError && error.status===401 ? "" : "Staging accounts are temporarily unavailable.");
    });
    return ()=>controller.abort();
  },[revision]);

  useEffect(()=>{
    if (!id) return;
    const controller=new AbortController();
    const read=<T,>(name:string)=>request<T>("accounts/"+id+"/"+name,undefined,controller.signal);
    void Promise.all([
      read<{valuation:Valuation}>("valuation"),read<{rows:RecordRow[]}>("positions"),read<{rows:RecordRow[]}>("instructions"),
      read<{rows:RecordRow[]}>("history"),read<{rows:RecordRow[]}>("transactions"),
    ]).then(([valuation,positions,instructions,history,transactions])=>{
      if (!controller.signal.aborted) setDetail({id,valuation:valuation.valuation,positions:positions.rows,
        pending:instructions.rows.filter(row=>row.kind!=="protection" && ["working","armed"].includes(row.state)),
        history:history.rows,transactions:transactions.rows});
    }).catch(()=>{
      if (!controller.signal.aborted) {setDetail(undefined);setFailure("Account records are temporarily unavailable.");}
    });
    return ()=>controller.abort();
  },[id,revision]);

  useEffect(()=>{
    const reload=()=>refresh(value=>value+1);
    window.addEventListener("focus",reload);
    return ()=>window.removeEventListener("focus",reload);
  },[]);

  async function authenticate(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();setBusy(true);setNotice("");
    const {action,...form}=Object.fromEntries(new FormData(event.currentTarget).entries()) as Record<string,string>;
    try {
      await request("auth/"+action,form);
      if (action==="login") refresh(value=>value+1);
      else setNotice(action==="verify" || action==="reset-confirm" ? "Confirmed. Sign in to continue." : "Check staging email for the verification or reset token.");
    } catch {setNotice("Authentication request could not be completed. Check your details and try again.");}
    finally {setBusy(false);}
  }

  async function action(work:()=>Promise<void>){
    setBusy(true);setNotice("");
    try {await work();} catch {setNotice("The staging security action could not be completed.");}
    finally {setBusy(false);}
  }

  const records=detail?.id===id ? detail : undefined;
  return <div className="stack">
    {failure && <p role="alert">{failure}</p>}
    <Button variant="outline" onClick={()=>refresh(value=>value+1)}>Refresh staging accounts</Button>
    {signedOut ? <Panel title="Staging identity"><form className="stack" onSubmit={authenticate}>
      <label className="field">Action<select name="action"><option value="login">Sign in</option><option value="register">Register</option>
        <option value="verify">Verify email</option><option value="reset">Request password reset</option>
        <option value="reset-confirm">Set new password</option></select></label>
      <label className="field">Email<input name="email" type="email" autoComplete="username" /></label>
      <label className="field">Password<input name="password" type="password" /></label>
      <label className="field">Authenticator code<input name="otp" autoComplete="one-time-code" inputMode="numeric" /></label>
      <label className="field">Verification or reset token<input name="token" autoComplete="off" /></label>
      <Button type="submit" disabled={busy}>Continue</Button>
    </form></Panel> : !accounts && !failure ? <p role="status">Checking staging session…</p> : null}
    {notice && <p role="status">{notice}</p>}
    {accounts && <>
      <Panel title="Trading accounts">
        {active ? <>
          <label className="field">Staging trading account<select value={active.account_id} onChange={event=>setSelected(event.target.value)}>
            {accounts.map(row=><option key={row.account_id} value={row.account_id} disabled={!row.eligible && accounts.some(item=>item.eligible)}>
              {row.currency} · {row.account_id.slice(-8)} · {row.eligible ? "Eligible" : "Restricted"}</option>)}
          </select></label>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {[["Balance",records?.valuation.actualBalance ?? active.balance],["Equity",records ? records.valuation.equity : active.equity],
              ["Used margin",records ? records.valuation.usedMargin : active.used_margin],["Free margin",records ? records.valuation.freeMargin : active.free_margin],
              ["Floating P&L",records?.valuation.unrealizedPnl],["Margin level",records?.valuation.marginLevel==null ? null : records.valuation.marginLevel+"%"]]
              .map(([label,value])=><div key={label} className="rounded-lg border border-current/15 p-3"><p className="fine">{label}</p><p>{shown(value)}</p></div>)}
          </div>
          {active.eligible && <Button asChild><a href={"http://localhost:3102/live?account="+active.account_id}>Trade this staging account</a></Button>}
        </> : <p>No staging accounts have been assigned. Eligibility and funding require staging provisioning.</p>}
        <p>Native deposits and withdrawals are unavailable in isolated staging.</p>
      </Panel>
      {id && !records && !failure && <p role="status">Loading account activity…</p>}
      {records && <>
        <Rows title="Open positions" values={records.positions} fields={{instrument_id:"Instrument ID",remaining:"Lots",margin:"Margin"}} />
        <Rows title="Pending orders" values={records.pending} fields={{instrument_id:"Instrument ID",kind:"Type",side:"Side",state:"Status"}} />
        <Rows title="Trade history" values={records.history} fields={{executed_at:"Executed",price:"Price",delta:"Lots",pnl:"Realized P&L",commission:"Commission"}} />
        <Rows title="Account transactions" values={records.transactions} fields={{created_at:"Recorded",kind:"Type",amount:"Amount",currency:"Currency"}} />
      </>}
      <Panel title="Staging identity and security">
        <p>{profile?.email} · {profile?.verified ? "Email verified" : "Email verification unavailable"}</p>
        <Button disabled={busy} variant="outline" onClick={()=>void action(async()=>{
          setDevices((await request<{sessions:Device[]}>("security/sessions")).sessions);
        })}>Load sessions</Button>
        {devices?.map(device=><div key={device.id} className="flow">
          <span>{device.current?"This session":"Another session"} · Expires {device.refreshExpires}</span>
          <Button disabled={busy} variant="outline" onClick={()=>void action(async()=>{
            await request("security/sessions/"+device.id+"/revoke",{});
            setDevices(undefined);refresh(value=>value+1);
          })}>Revoke session</Button></div>)}
        <form className="stack" onSubmit={event=>{
          event.preventDefault();const password=String(new FormData(event.currentTarget).get("password"));
          void action(async()=>setAuthenticator((await request<{otpUri:string}>("security/mfa/setup",{password})).otpUri));
        }}>
          <label className="field">Current password<input name="password" type="password" required /></label>
          <Button type="submit" disabled={busy}>Set up authenticator</Button>
        </form>
        {authenticator && <form className="stack" onSubmit={event=>{
          event.preventDefault();const otp=String(new FormData(event.currentTarget).get("otp"));
          void action(async()=>{await request("security/mfa/confirm",{otp});setAuthenticator("");setNotice("Authenticator enabled. Sign in again.");refresh(value=>value+1);});
        }}>
          <p>Keep this setup key private. Add it in your authenticator app.</p>
          <code className="break-all">{new URL(authenticator).searchParams.get("secret")}</code>
          <label className="field">Confirmation code<input name="otp" autoComplete="one-time-code" pattern="[0-9]{6}" required /></label>
          <Button type="submit" disabled={busy}>Confirm authenticator</Button>
        </form>}
        <Button disabled={busy} variant="outline" onClick={()=>void action(async()=>{
          await request("auth/logout",{});setAuthenticator("");refresh(value=>value+1);
        })}>Sign out of staging</Button>
      </Panel>
    </>}
  </div>;
}

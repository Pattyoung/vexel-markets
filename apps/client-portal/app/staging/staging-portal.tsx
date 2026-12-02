"use client";

import { Button,DataTable,Panel } from "@vexel/ui";
import { useEffect,useRef,useState,type FormEvent } from "react";

type Account={account_id:string;currency:string;eligible:boolean;balance:string;equity:string|null;free_margin:string|null;used_margin:string;
  accountType:string|null;leverage:number|null;decision:string|null;productPolicyId:string|null;
  initialDeposit?:{required:string;booked:string;currency:string;met:boolean};
  maintenanceBalance?:{required:string;booked:string;currency:string;met:boolean;restricted:boolean}};
type Product={id:string;accountType:string;currencies:string[];leverages:number[];assetClass?:string;jurisdiction?:string;
  instruments?:{id:string;symbol:string;assetClass:string}[];
  marginModel?:string;leverageChanges?:string;minimumBalance?:Record<string,string>;minimumInitialDeposit?:Record<string,string>;
  commission?:{method:string;amount:string;currency:string}};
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
  const [products,setProducts]=useState<Product[]>([]);
  const [leverageHistory,setLeverageHistory]=useState<{account:string;rows:RecordRow[]}>();
  const leverageRequest=useRef<{account:string;leverage:string;key:string}|undefined>(undefined);
  const [selectedProduct,setSelectedProduct]=useState("");
  const accountRequest=useRef<{payload:string;key:string}|undefined>(undefined);
  const [selected,setSelected]=useState(preferredAccount ?? "");
  const [detail,setDetail]=useState<Detail>();
  const [devices,setDevices]=useState<Device[]>();
  const [profile,setProfile]=useState<{email:string;verified:boolean}>();
  const [signedOut,setSignedOut]=useState(false);
  const [revision,refresh]=useState(0);
  const [failure,setFailure]=useState("");
  const [notice,setNotice]=useState("");
  const [authenticator,setAuthenticator]=useState("");
  const [recoveryAuthenticator,setRecoveryAuthenticator]=useState("");
  const [recoveryCodes,setRecoveryCodes]=useState<string[]>();
  const [busy,setBusy]=useState(false);
  const active=accounts?.find(row=>row.account_id===selected)
    ?? accounts?.find(row=>row.eligible) ?? accounts?.[0];
  const id=active?.account_id;
  const product=products.find(row=>row.id===selectedProduct) ?? products[0];
  const activeProduct=products.find(row=>row.id===active?.productPolicyId);

  useEffect(()=>{
    const controller=new AbortController();
    void Promise.all([
      request<{environment:string;accounts:Account[]}>("accounts",undefined,controller.signal),
      request<{profile:{email:string;verified:boolean}}>("profile",undefined,controller.signal),
      request<{rows:Product[]}>("account-products",undefined,controller.signal),
    ]).then(([summary,identity,available])=>{
      if (controller.signal.aborted) return;
      if (summary.environment!=="staging_test") throw new Error("Unexpected account environment");
      setAccounts(summary.accounts);setProducts(available.rows);setProfile(identity.profile);setSignedOut(false);setFailure("");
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
    void read<{rows:RecordRow[]}>("leverage").then(result=>{
      if (!controller.signal.aborted) setLeverageHistory({account:id,rows:result.rows});
    }).catch(()=>{if (!controller.signal.aborted) setLeverageHistory(undefined);});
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
      const result=await request<{otpUri?:string;recoveryCodes?:string[]}>("auth/"+action,form);
      if (action==="login") {setRecoveryCodes(undefined);setRecoveryAuthenticator("");refresh(value=>value+1);}
      else if (action==="recover-mfa") {
        setRecoveryAuthenticator(result.otpUri ?? "");
        setRecoveryCodes(result.recoveryCodes);
        setNotice(result.recoveryCodes ? "Authenticator replaced. Save your new recovery codes and sign in." : "Add the replacement key and enter its code to finish recovery.");
      }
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
      <label className="field">Action<select name="action" aria-label="Staging authentication action"><option value="login">Sign in</option><option value="register">Register</option>
        <option value="verify">Verify email</option><option value="reset">Request password reset</option>
        <option value="reset-confirm">Set new password</option><option value="recover-mfa">Recover lost authenticator</option></select></label>
      <label className="field">Email<input name="email" type="email" autoComplete="username" /></label>
      <label className="field">Password<input name="password" type="password" /></label>
      <label className="field">Authenticator code<input name="otp" autoComplete="one-time-code" inputMode="numeric" /></label>
      <label className="field">Verification or reset token<input name="token" autoComplete="off" /></label>
      <label className="field">One-time recovery code<input name="recoveryCode" autoComplete="off" spellCheck={false} /></label>
      {recoveryAuthenticator && <p>Replacement authenticator key <code className="break-all">{new URL(recoveryAuthenticator).searchParams.get("secret")}</code></p>}
      <Button type="submit" disabled={busy}>Continue</Button>
    </form></Panel> : !accounts && !failure ? <p role="status">Checking staging session…</p> : null}
    {notice && <p role="status">{notice}</p>}
    {recoveryCodes && <Panel title="Save your one-time recovery codes">
      <p>Store these privately. They are shown once and replace your previous set.</p>
      <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2">{recoveryCodes.map(code=><li key={code}><code>{code}</code></li>)}</ul>
      <Button variant="outline" onClick={()=>setRecoveryCodes(undefined)}>Hide codes</Button>
    </Panel>}
    {accounts && <>
      <Panel title="Trading accounts">
        {active ? <>
          <label className="field">Staging trading account<select value={active.account_id} onChange={event=>setSelected(event.target.value)}>
            {accounts.map(row=><option key={row.account_id} value={row.account_id}>
              {row.currency} · {row.account_id.slice(-8)} · {row.decision==="closed" ? "Closed" : row.eligible ? "Eligible" : "Restricted"}</option>)}
          </select></label>
          <p>Account ID <code>{active.account_id}</code></p>
          {active.accountType && <p>{active.accountType} · 1:{active.leverage} · Policy {active.productPolicyId}</p>}
          {active.initialDeposit && <p>Initial deposit {active.initialDeposit.met ? "met" : "required before opening trades"} ·
            Booked {active.initialDeposit.booked} of {active.initialDeposit.required} {active.initialDeposit.currency}</p>}
          {active.maintenanceBalance && <p>Maintenance balance {active.maintenanceBalance.met ? "met" :
            active.maintenanceBalance.restricted ? "below threshold · new exposure restricted" : "below threshold · warning"} ·
            Booked {active.maintenanceBalance.booked} of {active.maintenanceBalance.required} {active.maintenanceBalance.currency}</p>}
          {activeProduct?.instruments?.length ? <p>Product instruments {activeProduct.instruments.map(item=>item.symbol).join(", ")}</p> : null}
          {activeProduct?.leverageChanges && active.eligible && <form className="stack" onSubmit={event=>{
            event.preventDefault();
            const leverage=String(new FormData(event.currentTarget).get("leverage"));
            if (leverageRequest.current?.account!==active.account_id || leverageRequest.current.leverage!==leverage)
              leverageRequest.current={account:active.account_id,leverage,key:crypto.randomUUID()};
            setBusy(true);
            void request("accounts/"+active.account_id+"/leverage",{action:"request",leverage,key:leverageRequest.current.key})
              .then(()=>{leverageRequest.current=undefined;setNotice("Leverage request recorded.");refresh(value=>value+1);})
              .catch(()=>setFailure("The leverage request could not be recorded. Check your permitted options and existing requests."))
              .finally(()=>setBusy(false));
          }}>
            <p>Approved leverage changes apply to new exposure. Cancel working pending orders before Finance approval.</p>
            <label className="field">Requested leverage<select name="leverage" required>
              <option value="">Select leverage</option>
              {activeProduct.leverages.filter(value=>value!==active.leverage).map(value=><option key={value} value={value}>1:{value}</option>)}
            </select></label>
            <button className="action" disabled={busy}>Request leverage change</button>
          </form>}
          {leverageHistory?.account===active.account_id && leverageHistory.rows.length>0 && <ul>
            {leverageHistory.rows.map(row=><li key={row.id}>1:{row.from_leverage} to 1:{row.to_leverage} · {row.status} {row.reason}
              {row.status==="requested" && <button className="action" disabled={busy} onClick={()=>{
                setBusy(true);
                void request("accounts/"+active.account_id+"/leverage",{action:"cancelled",id:row.id,reason:"Customer cancellation"})
                  .then(()=>refresh(value=>value+1)).catch(()=>setFailure("The leverage request could not be cancelled."))
                  .finally(()=>setBusy(false));
              }}>Cancel request</button>}</li>)}
          </ul>}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {[["Balance",records?.valuation.actualBalance ?? active.balance],["Equity",records ? records.valuation.equity : active.equity],
              ["Used margin",records ? records.valuation.usedMargin : active.used_margin],["Free margin",records ? records.valuation.freeMargin : active.free_margin],
              ["Floating P&L",records?.valuation.unrealizedPnl],["Margin level",records?.valuation.marginLevel==null ? null : records.valuation.marginLevel+"%"]]
              .map(([label,value])=><div key={label} className="rounded-lg border border-current/15 p-3"><p className="fine">{label}</p><p>{shown(value)}</p></div>)}
          </div>
          {active.eligible && <Button asChild><a href={"http://localhost:3102/live?account="+active.account_id}>Trade this staging account</a></Button>}
          {active.accountType && active.decision!=="closed" && <details><summary>Deactivate this staging account</summary>
            <p>Only accounts with zero balance and no open trading or financing obligations can be deactivated.</p>
            <Button disabled={busy} variant="outline" onClick={()=>void action(async()=>{
              await request("accounts/"+active.account_id+"/deactivate",{});setNotice("Staging account deactivated.");refresh(value=>value+1);
            })}>Confirm account deactivation</Button></details>}
        </> : <p>No staging accounts have been assigned. Eligibility and funding require staging provisioning.</p>}
        <p>Native deposits and withdrawals are unavailable in isolated staging.</p>
      </Panel>
      <Panel title="Create staging account">
        {products.length>0 && <ul className="grid gap-2 sm:grid-cols-2">{products.map(offer=><li key={offer.id} className="rounded-lg border border-current/15 p-3">
          <p className="font-semibold">{offer.accountType}</p>
          <p>{offer.assetClass ?? "Multi-asset"} · {offer.currencies.join(", ")} · {offer.leverages.map(value=>"1:"+value).join(", ")}</p>
          {offer.instruments?.length ? <p>{offer.instruments.map(item=>item.symbol).join(", ")}</p> : null}
          {offer.minimumBalance && <p>Minimum balance for new exposure {Object.entries(offer.minimumBalance)
            .map(([currency,amount])=>amount+" "+currency).join(", ")}</p>}
          {offer.minimumInitialDeposit && <p>Minimum initial deposit {Object.entries(offer.minimumInitialDeposit)
            .map(([currency,amount])=>amount+" "+currency).join(", ")}</p>}
          <p>{offer.commission ? `Commission ${offer.commission.amount} ${offer.commission.currency} · ${offer.commission.method.replaceAll("_"," ")}`
            : "Instrument commission applies"}</p>
          {offer.jurisdiction && <p>Requires current {offer.jurisdiction} classification</p>}
        </li>)}</ul>}
        {product ? <form className="stack" onSubmit={event=>{
          event.preventDefault();
          const values=Object.fromEntries(new FormData(event.currentTarget)) as Record<string,string>;
          const payload=JSON.stringify(values);
          if (accountRequest.current?.payload!==payload) accountRequest.current={payload,key:crypto.randomUUID()};
          const key=accountRequest.current.key;
          void action(async()=>{
            const result=await request<{accountId:string}>("accounts",{...values,key});
            accountRequest.current=undefined;setSelected(result.accountId);
            setNotice("Account created. Trading requires separate eligibility approval.");refresh(value=>value+1);
          });
        }}>
          <label className="field">Account type<select name="policy" value={product.id} onChange={event=>setSelectedProduct(event.target.value)}>
            {products.map(row=><option value={row.id} key={row.id}>{row.accountType}</option>)}</select></label>
          <label className="field">Currency<select name="currency" key={product.id+"currency"}>
            {product.currencies.map(value=><option key={value}>{value}</option>)}</select></label>
          <label className="field">Leverage<select name="leverage" key={product.id+"leverage"}>
            {product.leverages.map(value=><option value={value} key={value}>1:{value}</option>)}</select></label>
          <Button disabled={busy} type="submit">Create staging account</Button>
        </form> : <p>No approved account configuration is available for this customer. A product may require a current Compliance classification and matching instrument policy.</p>}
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
          void action(async()=>{const result=await request<{recoveryCodes:string[]}>("security/mfa/confirm",{otp});
            setRecoveryCodes(result.recoveryCodes);setAuthenticator("");setNotice("Authenticator enabled. Sign in again.");refresh(value=>value+1);});
        }}>
          <p>Keep this setup key private. Add it in your authenticator app.</p>
          <code className="break-all">{new URL(authenticator).searchParams.get("secret")}</code>
          <label className="field">Confirmation code<input name="otp" autoComplete="one-time-code" pattern="[0-9]{6}" required /></label>
          <Button type="submit" disabled={busy}>Confirm authenticator</Button>
        </form>}
        <form className="stack" onSubmit={event=>{
          event.preventDefault();const values=Object.fromEntries(new FormData(event.currentTarget)) as Record<string,string>;
          event.currentTarget.reset();
          void action(async()=>setRecoveryCodes((await request<{recoveryCodes:string[]}>("security/mfa/recovery-codes",values)).recoveryCodes));
        }}>
          <label className="field">Password to regenerate codes<input name="password" type="password" required /></label>
          <label className="field">Current authenticator code<input name="otp" autoComplete="one-time-code" pattern="[0-9]{6}" required /></label>
          <Button type="submit" disabled={busy}>Regenerate recovery codes</Button>
        </form>
        <Button disabled={busy} variant="outline" onClick={()=>void action(async()=>{
          await request("auth/logout",{});setAuthenticator("");refresh(value=>value+1);
        })}>Sign out of staging</Button>
      </Panel>
    </>}
  </div>;
}

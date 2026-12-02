"use client";

import { useState,type FormEvent } from "react";

type Version={id:string;symbol:string;kind:string;status:string;effective_window:string;terms:object};
type Workspace={role:string;rows:Version[];instruments:{id:string;symbol:string;display_name:string}[];
  feeds:{id:string;provider:string;symbol:string;entitled:boolean;connection:string|null;last_event:string|null}[]};
const allowed:Record<string,string[]>={policy_reviewer:["review","reject","return"],finance:["finance"],policy_activator:["activate","retire"]};

export default function StagingPolicyWorkspace(){
  const [token,setToken]=useState("");
  const [workspace,setWorkspace]=useState<Workspace>();
  const [status,setStatus]=useState("");
  const [busy,setBusy]=useState(false);
  const [selected,setSelected]=useState("");
  const [accounts,setAccounts]=useState<{role:string;rows:{account_id:string;account_type:string;currency:string;leverage:number;
    policy_id:string;decision:string|null;eligible:boolean;maintenanceBalance?:{booked:string;required:string;met:boolean;restricted:boolean}}[]}>();
  const [mfaEvents,setMfaEvents]=useState<{event:string;identity_id:string|null;occurred_at:string;correlation_id:string}[]>();
  const [leverageChanges,setLeverageChanges]=useState<{id:string;account_id:string;from_leverage:number;to_leverage:number;
    status:string;reason:string|null;expires_at:string;evidence:object|null}[]>();
  const version=workspace?.rows.find(row=>row.id===selected);

  async function request(path:string,body?:object){
    const response=await fetch("/api/staging-policy"+path,{method:body ? "POST" : "GET",cache:"no-store",
      headers:{Authorization:"Bearer "+token,...(body ? {"Content-Type":"application/json"} : {})},
      body:body ? JSON.stringify(body) : undefined});
    const result=await response.json();
    if (!response.ok) throw new Error(String(result.reason ?? result.status));
    return result;
  }

  async function load(event:FormEvent){
    event.preventDefault();setBusy(true);setStatus("");
    try {setWorkspace(await request(""));} catch(error) {setWorkspace(undefined);setStatus((error as Error).message);}
    finally {setBusy(false);}
  }

  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    const action=String(data.get("action") ?? "propose");
    setBusy(true);setStatus("");
    try {
      const body=action==="propose" ? {
        instrumentId:data.get("instrument"),accountId:data.get("account"),kind:data.get("kind"),terms:JSON.parse(String(data.get("terms"))),
        effectiveFrom:new Date(String(data.get("from"))).toISOString(),effectiveTo:new Date(String(data.get("to"))).toISOString(),
        reason:data.get("reason"),
      } : {versionId:selected,reason:data.get("reason")};
      const result=await request("/"+action,body);
      setSelected(result.versionId);
      setWorkspace(await request(""));
      setStatus("Action recorded");
    } catch(error) {setStatus((error as Error).message);}
    finally {setBusy(false);}
  }

  return <main className="mx-auto max-w-5xl space-y-5 p-6">
    <h1 className="text-2xl font-semibold">Staging policy approvals</h1>
    <p>Isolated staging · No real-money authority</p>
    <form onSubmit={load} className="grid max-w-xl gap-2">
      <label>Staff access token <input className="w-full rounded border p-2" type="password" autoComplete="off"
        value={token} required onChange={event=>{setToken(event.target.value);setWorkspace(undefined);setAccounts(undefined);
          setMfaEvents(undefined);setLeverageChanges(undefined);}} /></label>
      <button className="rounded border p-2" disabled={busy}>Load policies</button>
    </form>
    <div className="flex flex-wrap gap-2">
      <button className="rounded border p-2" disabled={busy || !token} onClick={()=>void request("/accounts")
        .then(setAccounts,error=>setStatus(error.message))}>Load staging accounts</button>
      <button className="rounded border p-2" disabled={busy || !token} onClick={()=>void request("/mfa-events")
        .then(result=>setMfaEvents(result.rows),error=>setStatus(error.message))}>Load MFA security events</button>
      <button className="rounded border p-2" disabled={busy || !token} onClick={()=>void request("/leverage")
        .then(result=>setLeverageChanges(result.rows),error=>setStatus(error.message))}>Load leverage requests</button>
    </div>
    {status && <p role="status">{status.replaceAll("_"," ")}</p>}
    {leverageChanges && <section className="space-y-2"><h2>Leverage requests</h2>
      {leverageChanges.length===0 && <p>No leverage requests recorded.</p>}
      {leverageChanges.map(change=><article key={change.id} className="rounded border p-3">
        <p><code>{change.account_id}</code> · 1:{change.from_leverage} to 1:{change.to_leverage} · {change.status}</p>
        <p>{change.reason ?? "Expires "+change.expires_at}</p>
        {change.evidence && <details><summary>Decision evidence</summary><pre className="overflow-auto">{JSON.stringify(change.evidence,null,2)}</pre></details>}
        {(accounts?.role ?? workspace?.role)==="finance" && change.status==="requested" && <form className="grid gap-2" onSubmit={event=>{
          event.preventDefault();
          const terms=Object.fromEntries(new FormData(event.currentTarget));
          setBusy(true);
          void request("/accounts/"+change.account_id+"/leverage",{...terms,id:change.id})
            .then(async()=>{setLeverageChanges((await request("/leverage")).rows);setStatus("Leverage decision recorded");})
            .catch(error=>setStatus(error.message)).finally(()=>setBusy(false));
        }}>
          <label>Leverage decision <select name="action"><option value="approved">Approve</option>
            <option value="rejected">Reject</option></select></label>
          <label>Decision reason <input name="reason" required maxLength={255} /></label>
          <button className="rounded border p-2" disabled={busy}>Record leverage decision</button>
        </form>}
      </article>)}
    </section>}
    {accounts && <section className="space-y-2">
      <h2>Staging account configurations</h2>
      {accounts.rows.length===0 && <p>No self-service accounts have been created.</p>}
      <ul>{accounts.rows.map(row=><li key={row.account_id}>
        <code>{row.account_id}</code> · {row.account_type} · {row.currency} · 1:{row.leverage} · {row.decision ?? "Pending review"}
        <br />Account policy <code>{row.policy_id}</code>
        {row.maintenanceBalance && <p>Maintenance balance {row.maintenanceBalance.booked} of {row.maintenanceBalance.required} {row.currency}
          {" · "}{row.maintenanceBalance.met ? "Met" : row.maintenanceBalance.restricted ? "Opening restricted" : "Warning"}</p>}</li>)}</ul>
      {accounts.role==="compliance_reviewer" && <form className="grid gap-2" onSubmit={event=>{
        event.preventDefault();
        const data=Object.fromEntries(new FormData(event.currentTarget));
        void request("/jurisdiction",data).then(()=>setStatus("Jurisdiction classification recorded"))
          .catch(error=>setStatus(error.message));
      }}>
        <label>Customer identity ID <input name="customer" required /></label>
        <label>Approved jurisdiction code <input name="jurisdiction" pattern="[A-Z]{2}" required /></label>
        <label>Classification evidence <input name="evidence" required /></label>
        <label>Classification expiry (ISO UTC) <input name="validUntil" required /></label>
        <button className="rounded border p-2">Record jurisdiction</button>
      </form>}
      {accounts.role==="compliance_reviewer" && accounts.rows.length>0 && <form className="grid gap-2" onSubmit={event=>{
        event.preventDefault();
        const {account,...data}=Object.fromEntries(new FormData(event.currentTarget));
        void request("/accounts/"+account+"/review",data).then(async()=>{setAccounts(await request("/accounts"));
          setStatus("Account review recorded");}).catch(error=>setStatus(error.message));
      }}>
        <label>Account to review <select name="account">{accounts.rows.map(row=><option key={row.account_id}>{row.account_id}</option>)}</select></label>
        <label>Eligibility decision <select name="decision"><option value="approved">Approve</option>
          <option value="suspended">Suspend</option><option value="rejected">Reject</option></select></label>
        <label>Evidence reference <input name="evidence" required /></label>
        <label>Approval expiry (ISO UTC) <input name="validUntil" /></label>
        <button className="rounded border p-2">Record account eligibility</button>
      </form>}
    </section>}
    {mfaEvents && <section><h2>MFA security events</h2>
      {mfaEvents.length===0 && <p>No MFA security events recorded.</p>}
      <ul>{mfaEvents.map((event,index)=><li key={event.correlation_id+":"+index}>
        {event.event} · {event.occurred_at} · {event.identity_id ?? "Unknown identity"}</li>)}</ul></section>}
    {workspace && <>
      <section className="space-y-2">
        <h2 className="text-lg font-medium">Policy versions</h2>
        <label>Policy version <select className="w-full rounded border p-2" value={selected} onChange={event=>setSelected(event.target.value)}>
          <option value="">Select a policy version</option>
          {workspace.rows.map(row=><option key={row.id} value={row.id}>{row.symbol} · {row.kind} · {row.status}</option>)}
        </select></label>
        {version && <><p>{version.effective_window}</p><pre className="overflow-auto rounded border p-3">{JSON.stringify(version.terms,null,2)}</pre></>}
      </section>
      {workspace.role==="policy_author" && <form onSubmit={submit} className="grid gap-2 rounded border p-4">
        <h2 className="text-lg font-medium">Propose a policy</h2>
        <label>Instrument <select name="instrument" required>{workspace.instruments.map(row=>
          <option value={row.id} key={row.id}>{row.symbol} · {row.display_name}</option>)}</select></label>
        <label>Policy type <select name="kind"><option value="specification">Instrument specification</option><option value="risk">Risk</option>
          <option value="account_risk">Account portfolio risk</option><option value="history_rights">Historical data rights</option>
          <option value="account_product">Staging account product</option></select></label>
        <label>Account ID (account portfolio only) <input name="account" maxLength={36} /></label>
        <label>Effective from (ISO UTC) <input name="from" placeholder="2026-12-01T00:00:00Z" required /></label>
        <label>Effective until (ISO UTC) <input name="to" required /></label>
        <label>Terms (JSON) <textarea name="terms" rows={10} className="w-full rounded border p-2" required /></label>
        <label>Proposal reason <input name="reason" className="w-full rounded border p-2" required maxLength={255} /></label>
        <button className="rounded border p-2" disabled={busy}>Submit proposal</button>
      </form>}
      {version && allowed[workspace.role] && <form onSubmit={submit} className="grid gap-2 rounded border p-4">
        <label>Policy action <select name="action">{[...allowed[workspace.role],
          ...(workspace.role==="policy_activator" && version.kind==="account_product" ? ["suspend","resume"] : [])].map(action=>
          <option key={action} value={action}>{action==="finance" ? "Finance approval" : action}</option>)}</select></label>
        <label>Decision reason <input name="reason" className="w-full rounded border p-2" required maxLength={255} /></label>
        <button className="rounded border p-2" disabled={busy}>Record decision</button>
      </form>}
      {["operations","dealing"].includes(workspace.role) && <section>
        <h2 className="text-lg font-medium">Reference feeds</h2>
        {!workspace.feeds.length && <p>No feed permissions are configured.</p>}
        {workspace.feeds.map(feed=><p key={feed.id}>{feed.provider} · {feed.symbol} · {feed.entitled ? "Entitled" : "Unavailable"}
          {" · "}{feed.connection ?? "No connection evidence"}{feed.last_event ? " · "+feed.last_event : ""}</p>)}
      </section>}
    </>}
  </main>;
}

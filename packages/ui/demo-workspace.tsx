"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Button } from "./button";
import { DataTable, Panel, State } from "./primitives";

type Row = Record<string, unknown>;
type Data = { value?: Row; error?: string; status?: number };
class ApiError extends Error { constructor(message: string, readonly status: number) { super(message); } }

async function request(path: string, body?: Row, key?: string, method = body ? "POST" : "GET"): Promise<Row> {
  const response = await fetch("/api/demo/" + path, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(key ? { "Idempotency-Key": key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const data = await response.json();
  if (!response.ok) throw new ApiError(Array.isArray(data.message) ? data.message.join(" · ") : data.message ?? "Demo request failed", response.status);
  return data;
}

function useData(path: string, interval = 0) {
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<Data & { path?: string }>({});
  useEffect(() => {
    if (!path) return;
    let active = true;
    let pending = false;
    async function read() {
      if (pending) return;
      pending = true;
      try {
        const value = await request(path);
        if (active) setData({ path, value });
      } catch (error) {
        if (active) setData({ path, error: error instanceof Error ? error.message : "Demo data unavailable", status: error instanceof ApiError ? error.status : undefined });
      } finally { pending = false; }
    }
    void read();
    const timer = interval ? setInterval(() => void read(), interval) : undefined;
    return () => { active = false; clearInterval(timer); };
  }, [path, refresh, interval]);
  return { data: data.path === path ? data : {}, reload: () => setRefresh(value => value + 1) };
}

type Field = { name: string; label: string; type?: string; pattern?: string };
function ActionForm({ fields, label, run }: { fields: Field[]; label: string; run: (values: Record<string, string>) => Promise<string> }) {
  const [result, setResult] = useState<{ text: string; error: boolean }>();
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setResult(undefined);
    const values = Object.fromEntries([...new FormData(event.currentTarget)].map(([key, value]) => [key, String(value)]));
    try { setResult({ text: await run(values), error: false }); }
    catch (error) { setResult({ text: error instanceof Error ? error.message : "Request failed", error: true }); }
    finally { setBusy(false); }
  }
  return <form className="stack" onSubmit={submit}>
    {fields.map(field => <label key={field.name} className="field">{field.label}
      <input name={field.name} type={field.type ?? "text"} pattern={field.pattern} required maxLength={150} />
    </label>)}
    <Button type="submit" disabled={busy}>{busy ? "Working…" : label}</Button>
    {result && <State title={result.text} error={result.error} />}
  </form>;
}

export function DemoSignIn({ staff = false, register = false, done }: { staff?: boolean; register?: boolean; done?: () => void }) {
  const fields: Field[] = [
    { name: "email", label: "Demo email", type: "email" }, { name: "password", label: "Demo password", type: "password" },
    ...(register ? [{ name: "displayName", label: "Display name" }, { name: "invitation", label: "Demo invitation", type: "password" }] : []),
    ...(staff ? [{ name: "otp", label: "Staff verification code", pattern: "[0-9]{6}" }] : []),
  ];
  return <Panel title={register ? "Register demo identity" : staff ? "Staff demo sign in" : "Demo sign in"}>
    <ActionForm fields={fields} label={register ? "Register" : "Sign in"} run={async values => {
      await request(register ? "onboarding/registrations" : "auth/login", values);
      done?.();
      return register ? "Demo identity created. Sign in to continue." : "Signed in to the demo.";
    }} />
  </Panel>;
}

function rowsFrom(data: Row, key: string): Row[] {
  return Array.isArray(data[key]) ? data[key] as Row[] : [];
}

function show(value: unknown) {
  if (value === null || value === undefined) return "Unavailable";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function Records({ rows, label, fields }: { rows: Row[]; label: string; fields?: string[] }) {
  const columns = fields ?? Object.keys(rows[0] ?? {});
  return <DataTable name={label} columns={columns} rows={rows.map(row => columns.map(column => show(row[column])))} empty="No recorded demo data" />;
}

function Readout({ data, children }: { data: Data; children: (value: Row) => ReactNode }) {
  if (data.error) return <State title={data.error} error />;
  if (!data.value) return <State title="Loading demo data" loading />;
  return children(data.value);
}

function useRetryablePost() {
  const previous = useRef<{ signature: string; key: string; path: string; payload: Row } | null>(null);
  const [unresolved, setUnresolved] = useState(false);
  async function send(path: string, payload: Row) {
    const signature = JSON.stringify([path, payload]);
    if (previous.current && previous.current.signature !== signature) throw new Error("Resolve the previous request using its original inputs before submitting a different request.");
    const key = previous.current?.key ?? crypto.randomUUID();
    previous.current = { signature, key, path, payload };
    try {
      const response = await request(path, payload, key);
      previous.current = null;
      setUnresolved(false);
      return response;
    } catch (error) {
      if (error instanceof ApiError && [400, 404, 409].includes(error.status)) previous.current = null;
      setUnresolved(previous.current !== null);
      throw error;
    }
  }
  return { send, unresolved, retry: async () => {
    if (!previous.current) return undefined;
    return send(previous.current.path, previous.current.payload);
  } };
}

export function CustomerWorkspace({ page, terminal = false }: { page: string; terminal?: boolean }) {
  const accounts = useData("accounts");
  const options = useData(accounts.data.value ? "account-options" : "");
  const [accountCurrency,setAccountCurrency]=useState("USD");
  const list = rowsFrom(accounts.data.value ?? {}, "accounts");
  const [selected, select] = useState("");
  const id = selected || String(list[0]?.id ?? "");
  const currency = String(list.find(account=>account.id===id)?.currency ?? "USD");
  const dashboard=!terminal && ["/","/account-overview","/trading-accounts"].includes(page);
  const risk = useData(id ? `accounts/${id}/risk` : "");
  const valuations = useData(id && (terminal || dashboard) ? `accounts/${id}/valuation` : "");
  const offers = useData(id && terminal ? `accounts/${id}/requotes` : "");
  const cash = useData(id && !terminal ? `accounts/${id}/transactions` : "");
  const orders = useData(id && (terminal || dashboard) ? `accounts/${id}/orders` : "");
  const positions = useData(id && (terminal || dashboard) ? `accounts/${id}/positions` : "");
  const instructions=useData(id && dashboard ? `accounts/${id}/automation` : "");
  const market = useData(terminal && accounts.data.value ? "market/snapshot" : "", 2000);
  const { send: post, unresolved, retry } = useRetryablePost();
  const [notice, setNotice] = useState("");
  async function sessionAction(action: "create" | "logout") {
    try {
      const result=await request(action === "create" ? "accounts" : "auth/logout", action === "create" ? { currency: accountCurrency } : {});
      select("");
      accounts.reload();
      setNotice(action === "create" ? `Virtual ${show(result.currency)} account created` : "");
    } catch (error) { setNotice(error instanceof Error ? error.message : "Demo action failed"); }
  }
  if (accounts.data.status === 401) return <DemoSignIn done={accounts.reload} />;
  if (!terminal && accounts.data.value && ["/profile","/security","/verification"].includes(page)) return <IdentityWorkspace page={page} onSessionEnd={accounts.reload} />;
  return <div className="stack">
    <Readout data={accounts.data}>{() => <>
      <div className="flow"><Button onClick={() => void sessionAction("create")}>Create virtual {accountCurrency} account</Button><Button variant="outline" onClick={() => void sessionAction("logout")}>Sign out</Button></div>
      {dashboard && <>
        <label className="field">New account currency<select value={accountCurrency} onChange={event=>setAccountCurrency(event.target.value)}>
          {(Array.isArray(options.data.value?.currencies) ? options.data.value.currencies : ["USD"]).map(code=>
            <option key={String(code)} value={String(code)}>{String(code)}</option>)}
        </select></label>
        <p className="fine">Demo account · Trading terms and leverage are governed by approved backend policies.</p>
      </>}
      {notice && <State title={notice} />}
      {unresolved && <Button variant="outline" onClick={() => void retry().then(result => { if (result) { setNotice(`Original request: ${show(result.status)} · ${show(result.orderId ?? result.id)}`); cash.reload(); risk.reload(); orders.reload(); offers.reload(); valuations.reload(); } }, error => setNotice(error.message))}>Retry original request</Button>}
      {!id ? <State title="No demo trading accounts yet" /> :
        <label className="field">Demo account<select value={id} onChange={event => select(event.target.value)}>{list.map(account => <option key={String(account.id)} value={String(account.id)}>{String(account.id)} · {String(account.status)}</option>)}</select></label>}
    </>}</Readout>
    {id && <Panel title="Account risk"><Readout data={risk.data}>{value => <>
      <p>Virtual balance · {show(value.balance)} {show(value.currency)}</p>
      {(terminal || dashboard) && <Readout data={valuations.data}>{state => {
        const mark = state.valuation as Row | null;
          if (dashboard) return <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[["Equity",mark?.equity],["Used margin",state.usedMargin],["Free margin",mark?.freeMargin],
              ["Floating P&L",mark?.unrealizedPnl]].map(([label,amount])=><div className="rounded-lg border border-current/15 p-3" key={String(label)}>
                <dt className="fine">{String(label)}</dt><dd>{show(amount)}</dd></div>)}
            <div className="col-span-full text-sm"><dt className="fine">Margin level</dt>
              <dd>{mark?.marginLevelPercent == null ? "Unavailable" : `${show(mark.marginLevelPercent)}%`}</dd></div>
          </dl>;
        return mark ? <Records label="Portfolio valuation" rows={[{ ...state,...mark }]} fields={["realizedPnl","unrealizedPnl","equity","usedMargin","freeMargin","marginLevel"]} />
          : <p className="fine">Portfolio valuation is unavailable for this account.</p>;
      }}</Readout>}
    </>}</Readout></Panel>}
    {dashboard && id && <>
      <Panel title="Open positions"><Readout data={positions.data}>{value=><Records label="Open positions"
        rows={rowsFrom(value,"positions")} fields={["positionId","symbol","side","lots","entryPrice","usedMargin"]} />}</Readout></Panel>
      <Panel title="Pending orders"><Readout data={instructions.data}>{value=><Records label="Pending orders"
        rows={rowsFrom(value,"instructions").filter(row=>row.kind!=="protection" && (row.status==="working" || row.status==="armed"))}
        fields={["instrument_id","kind","side","status","reason"]} />}</Readout></Panel>
      <Panel title="Recent trading activity"><Readout data={orders.data}>{value=><Records label="Recent trading activity"
        rows={rowsFrom(value,"decisions").slice(0,10)} fields={["type","side","lots","requestedPrice","status","reason"]} />}</Readout></Panel>
    </>}
    {terminal ? <>
      <Panel title="Market prices"><Readout data={market.data}>{value => <MarketOrders instruments={rowsFrom(value, "instruments")} account={id} post={post} refresh={() => { orders.reload(); offers.reload(); valuations.reload(); positions.reload(); }} />}</Readout></Panel>
      {id && <Panel title="Open positions"><Readout data={positions.data}>{value=>{
        const open=rowsFrom(value,"positions");
        return <>
          <Records label="Open positions" rows={open} fields={["positionId","symbol","side","lots","entryPrice","usedMargin"]} />
          {open.length>0 && <ActionForm label="Submit exact-price close" fields={[
            {name:"positionId",label:"Position ID"},{name:"lots",label:"Volume to close (lots)",pattern:"[0-9]+([.][0-9]{1,10})?"},
          ]} run={async ({positionId,lots})=>{
            const position=open.find(row=>row.positionId===positionId);
            const instrument=rowsFrom(market.data.value ?? {},"instruments").find(row=>row.instrumentId===position?.instrumentId);
            const quote=instrument?.quote as Row | undefined;
            if (!position || !quote || Date.parse(String(quote.validUntil))<=Date.now()) throw new Error("No current executable close quote.");
            const side=position.side==="buy" ? "sell" : "buy";
            const result=await post(`accounts/${id}/orders`,{instrumentId:position.instrumentId,positionId,
              quoteId:quote.id,type:"market",side,lots,requestedPrice:side==="buy" ? quote.ask : quote.bid});
            positions.reload();orders.reload();offers.reload();valuations.reload();risk.reload();
            return `Close decision · ${show(result.status)} · ${show(result.reason)}`;
          }} />}
        </>;
      }}</Readout></Panel>}
      {id && <Panel title="Requote offers"><Readout data={offers.data}>{value => {
        const outstanding = rowsFrom(value,"offers").filter(row => row.status === "offered");
        return outstanding.length ? outstanding.map(row => <div className="flow" key={String(row.id)}>
          <span>{show(row.side)} · {show(row.lots)} lots · {show(row.price)} · expires {show(row.expiresAt)}</span>
          {["accept","reject"].map(action => <Button key={action} variant="outline" disabled={unresolved} onClick={() => {
            void post(`accounts/${id}/requotes/${row.id}/${action}`, {}).then(result => setNotice(`Requote result · ${show(result.status)}`),
              error => setNotice(error.message)).finally(() => { offers.reload(); orders.reload(); valuations.reload(); risk.reload(); positions.reload(); });
          }}>{action === "accept" ? "Accept price" : "Reject offer"}</Button>)}
        </div>) : <State title="No outstanding requote offers" />;
      }}</Readout></Panel>}
      {id && <AutomatedOrders key={id} account={id} post={post} />}
      {id && <Panel title="Order decisions"><Readout data={orders.data}>{value => <Records label="Order history" rows={rowsFrom(value, "decisions")} fields={["type", "side", "lots", "requestedPrice", "status", "reason"]} />}</Readout></Panel>}
    </> : id && <>
      {(page === "/deposits" || page === "/withdrawals") && <NativeFunding key={id+page} account={id}
        deposit={page === "/deposits"} post={post} refresh={() => { cash.reload(); risk.reload(); }} />}
      {(page === "/deposits" || page === "/withdrawals" || page === "/transfers") && <Panel title="Virtual funds only">
        <ActionForm key={id + page} label={page === "/transfers" ? "Post demo transfer" : "Post virtual transaction"} fields={[
          ...(page === "/transfers" ? [{ name: "destinationId", label: "Destination demo account ID" }] : []),
          { name: "amount", label: `Amount in virtual ${currency}`, pattern: "[0-9]+([.][0-9]{1,12})?" },
        ]} run={async values => {
          const payload = { ...values, currency, ...(page === "/transfers" ? { sourceId: id } : {}) };
          const result = await post(page === "/transfers" ? "transfers" : `accounts/${id}${page}`, payload);
          cash.reload(); risk.reload();
          return `Virtual transaction ${show(result.status)} · ${show(result.id)}`;
        }} />
      </Panel>}
      <Panel title="Virtual transaction history"><Readout data={cash.data}>{value => <Records label="Virtual transaction history" rows={rowsFrom(value, "operations")} fields={["kind", "amount", "currency", "status", "createdAt"]} />}</Readout></Panel>
    </>}
  </div>;
}

function IdentityWorkspace({page,onSessionEnd}:{page:string;onSessionEnd:()=>void}) {
  const profile=useData("me");
  const verification=useData(page==="/verification" ? "identity/verification" : "");
  const [document,setDocument]=useState<File>();
  const [notice,setNotice]=useState<{message:string;error?:boolean}>();
  const [busy,setBusy]=useState(false);
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!document || document.size>262144) return setNotice({message:"Choose a fictional PDF up to 256 KiB.",error:true});
    setBusy(true);
    try {
      const bytes=new Uint8Array(await document.arrayBuffer());
      const chunks:string[]=[];
      for (let start=0;start<bytes.length;start+=8192) chunks.push(String.fromCharCode(...bytes.subarray(start,start+8192)));
      const result=await request("identity/verification",{document:btoa(chunks.join("")),contentType:"application/pdf"});
      setDocument(undefined);
      setNotice({message:result.documentStatus==="clean_fixture" ? "Submitted for manual review." : "Document is quarantined and unavailable for review."});
      verification.reload();
    } catch (error) {setNotice({message:error instanceof Error ? error.message : "Upload failed",error:true});}
    finally {setBusy(false);}
  }
  return <div className="stack">
    {page==="/verification" ? <Panel title="Manual identity verification · Local test">
      <p>Upload fictional test documents only. Staff review is required for native crypto withdrawals. Other demo actions remain available.</p>
      <Readout data={verification.data}>{value=>{
        const latest=value.verification as Row;
        return <><p role="status">Status · {show(latest.status).replaceAll("_"," ")}</p>
          {typeof latest.documentStatus==="string" && <p>Document · {latest.documentStatus.replaceAll("_"," ")}</p>}
          {typeof latest.feedback==="string" && <p>Staff feedback · {latest.feedback}</p>}
          {(["not_submitted","rejected","more_information"].includes(String(latest.status)) ||
            (latest.status==="pending_review" && ["scanner_unavailable","rejected","expired_deleted","legacy_unscanned"].includes(String(latest.documentStatus)))) &&
            <form className="stack" onSubmit={submit}>
              <label className="field">Fictional verification PDF<input type="file" accept=".pdf,application/pdf" required
                onChange={event=>setDocument(event.target.files?.[0])} /></label>
              <Button type="submit" disabled={busy}>{busy ? "Submitting…" : "Submit for review"}</Button>
            </form>}</>;
      }}</Readout>
      {notice && <State title={notice.message} error={notice.error} />}
    </Panel> : <Panel title={page==="/security" ? "Account session" : "Personal information"}>
      <Readout data={profile.data}>{value=><><p>Demo email · {show(value.email)}</p>
        {page==="/profile" ? <><p>Display name · {show(value.displayName)}</p>
          <ActionForm label="Update display name" fields={[{name:"displayName",label:"New display name"}]} run={async values=>{
            await request("me",values,undefined,"PATCH");profile.reload();return "Profile updated.";
          }} /></> : <><p>Demo email verification, password recovery and customer MFA are unavailable in this environment.</p>
          <ActionForm label="Change password and sign out" fields={[{name:"currentPassword",label:"Current password",type:"password"},
            {name:"newPassword",label:"New password",type:"password"}]} run={async values=>{
              await request("auth/change-password",values);onSessionEnd();return "Password changed. Sign in with the new password.";
            }} />
          <Button variant="outline" onClick={()=>void request("auth/logout",{}).then(onSessionEnd,
            error=>setNotice({message:error.message,error:true}))}>Sign out of this session</Button></>}
      </>}</Readout>
      {notice && <State title={notice.message} error={notice.error} />}
    </Panel>}
  </div>;
}

type Post = (path: string, payload: Row) => Promise<Row>;

function AutomatedOrders({account,post}:{account:string;post:Post}) {
  const root=`accounts/${account}/automation`;
  const {data,reload}=useData(root,3000);
  return <Panel title="Pending orders and position protection">
    <ActionForm label="Save order or protection" fields={[
      {name:"instrumentId",label:"Instrument ID"},{name:"side",label:"Execution side (buy or sell)",pattern:"buy|sell"},
      {name:"kind",label:"Kind (limit, stop, stop_limit or protection)",pattern:"limit|stop|stop_limit|protection"},
      {name:"lots",label:"Lots or none"},{name:"positionId",label:"Protected position ID or none"},
      {name:"trigger",label:"Stop trigger or none"},{name:"limit",label:"Limit price or none"},
      {name:"stopLoss",label:"Stop-loss or none"},{name:"takeProfit",label:"Take-profit or none"},
      {name:"trail",label:"Trailing distance in price units or none"},{name:"expiresAt",label:"Expiry (ISO 8601) or none"},
      {name:"id",label:"Instruction ID to amend or none"},{name:"revision",label:"Revision to amend or none"},
    ]} run={async ({id,revision,...fields})=>{
      const payload=Object.fromEntries(Object.entries(fields).filter(([,value])=>value!=="none"));
      const result=id==="none" ? await post(root,payload) : await post(root+"/"+id+"/amend",{...payload,revision});
      reload();return `Instruction ${show(result.status)} · ${show(result.id)}`;
    }} />
    <ActionForm label="Cancel instruction" fields={[{name:"id",label:"Instruction ID"},{name:"revision",label:"Current revision"}]}
      run={async ({id,revision})=>{await post(root+"/"+id+"/cancel",{revision});reload();return "Instruction cancelled.";}} />
    <Readout data={data}>{value=><>
      <Records label="Automation instructions" rows={rowsFrom(value,"instructions")} fields={["id","instrument_id","position_id","kind","side","lots","sequence","status","reason","terms"]} />
      <Records label="Instruction history" rows={rowsFrom(value,"events")} fields={["instruction_id","status","reason","quote_id","order_id","occurred_at"]} />
      <Records label="Margin and stop-out history" rows={rowsFrom(value,"risk")} fields={["status","evidence","order_id","occurred_at"]} />
    </>}</Readout>
  </Panel>;
}

function NativeFunding({account,deposit,post,refresh}:{account:string;deposit:boolean;post:Post;refresh:()=>void}) {
  const root=`accounts/${account}/crypto/`;
  const assets=useData(root+"assets");
  const history=useData(root+(deposit ? "deposits" : "withdrawals"),10000);
  const [selected,setSelected]=useState("");
  const [instructions,setInstructions]=useState<Row>();
  const [notice,setNotice]=useState("");
  const options=rowsFrom(assets.data.value ?? {},"assets");
  const chosen=options.find(asset=>asset.id===selected) ?? options[0];
  if (!chosen) return <Panel title="Native crypto · Local test">
    <Readout data={assets.data}>{()=> <p>No approved local test assets or networks are available for this account.</p>}</Readout>
  </Panel>;
  const assetId=String(chosen.id);
  const update=()=>{history.reload();refresh();};
  return <Panel title={deposit ? "Native crypto deposit · LOCAL TEST" : "Native crypto withdrawal · LOCAL TEST"}>
    <label className="field">Asset and network<select value={assetId} onChange={event=>{
      setSelected(event.target.value);setInstructions(undefined);setNotice("");
    }}>{options.map(asset=><option key={String(asset.id)} value={String(asset.id)}>{show(asset.symbol)} · {show(asset.network)}</option>)}</select></label>
    <p className="fine">Use only the selected local test network. Quantities are shown in atomic units ({show(chosen.decimals)} decimal places).</p>
    {notice && <State title={notice} />}
    {deposit ? <>
      <Button onClick={()=>void request(root+"address",{assetId}).then(setInstructions,error=>setNotice(error.message))}>Get deposit address</Button>
      {instructions && <div className="stack"><p>Deposit address <code>{show(instructions.address)}</code></p>
        <QRCodeSVG value={String(instructions.address)} title="Local test deposit address" size={144} marginSize={4} />
        <p>Minimum {show(chosen.minimum)} atomic units · {show(instructions.confirmations)} confirmations required</p></div>}
      <ActionForm label="Check transaction" fields={[{name:"hash",label:"On-chain transaction hash",pattern:"0x[0-9a-f]{64}"}]}
        run={async ({hash})=>{await request(root+"detect",{assetId,hash});history.reload();return "Node verification refreshed.";}} />
    </> : <>
      <p className="fine">An approved identity review is required before requesting a native withdrawal. Operations must separately approve the exact transaction before signing or broadcast.</p>
      <a href="/verification">Check identity verification</a>
      <ActionForm label="Request withdrawal" fields={[{name:"destination",label:"Destination address",pattern:"0x[0-9a-fA-F]{40}"},
        {name:"units",label:"Amount in atomic units",pattern:"[1-9][0-9]{0,77}"}]}
        run={async values=>{const result=await post(root+"withdrawals",{...values,assetId});update();return `Awaiting manual approval · ${show(result.id)}`;}} />
    </>}
    <Readout data={history.data}>{value=>{
      const entries=rowsFrom(value,deposit ? "deposits" : "withdrawals");
      return <>
        <Records label={deposit ? "On-chain deposit history" : "On-chain withdrawal history"} rows={entries}
          fields={deposit ? ["network","units","hash","confirmations","status"] : ["network","units","reservedAmount","maximumNetworkFeeUnits","hash","status"]} />
        {entries.filter(row=>typeof row.explorerUrl==="string").map(row=>
          <p className="fine" key={String(row.id)}><a href={String(row.explorerUrl)} target="_blank" rel="noreferrer">View {show(row.hash)} on explorer</a></p>)}
        {entries.filter(row=>deposit ? ["detected","confirming"].includes(String(row.status)) : row.status==="broadcast").map(row=>
          <Button variant="outline" key={String(row.id)} onClick={()=>{
            const action=deposit ? `deposits/${row.id}/credit` : `withdrawals/${row.id}/settle`;
            void request(root+action,{}).then(()=>setNotice("Verified accounting settlement posted."),error=>setNotice(error.message)).finally(update);
          }}>{deposit ? "Check deposit finality" : "Check withdrawal finality"} · {show(row.id)}</Button>)}
      </>;
    }}</Readout>
  </Panel>;
}

function MarketOrders({ instruments, account, post, refresh }: { instruments: Row[]; account: string; post: Post; refresh: () => void }) {
  return <>
    <Records label="Market instruments" rows={instruments.map(row => ({ ...row, ...(row.quote as Row ?? {}) }))} fields={["symbol", "source", "priceOrigin", "pricingStatus", "status", "bid", "ask", "executionEligible", "validUntil"]} />
    <p className="fine">Demo orders record an admission decision. Fills, open positions, protection and position changes require approved execution rules.</p>
    {account && instruments.some(row => row.quote && row.source!=="kraken-spot") && <ActionForm label="Submit demo order request" fields={[
      { name: "symbol", label: "Instrument symbol" }, { name: "side", label: "Side (buy or sell)", pattern: "buy|sell" },
      { name: "lots", label: "Volume (lots)", pattern: "[0-9]+([.][0-9]{1,10})?" },
    ]} run={async ({ symbol, side, lots }) => {
      const instrument = instruments.find(row => row.symbol === symbol);
      if (instrument?.source==="kraken-spot") throw new Error("Live reference prices cannot execute in the demo account.");
      const quote = instrument?.quote as Row | undefined;
      if (!quote || Date.parse(String(quote.validUntil)) <= Date.now()) throw new Error("No current broker quote for this instrument.");
      const result = await post(`accounts/${account}/orders`, {
        instrumentId: instrument?.instrumentId, quoteId: quote.id, type: "market", side, lots, requestedPrice: side === "buy" ? quote.ask : quote.bid,
      });
      refresh();
      return `Order decision: ${show(result.status)} · ${show(result.reason)}`;
    }} />}
  </>;
}

const adminViews: Record<string, { path: string; keys: string[] }> = {
  "/": { path: "admin/market", keys: ["heads", "incidents"] },
  "/customers": { path: "admin/customers", keys: ["customers"] },
  "/accounts": { path: "admin/accounts", keys: ["accounts"] },
  "/verification": { path: "admin/identity", keys: ["submissions"] },
  "/trading-activity": { path: "admin/orders", keys: ["orders"] },
  "/orders": { path: "admin/orders", keys: ["orders"] },
  "/pricing": { path: "admin/market", keys: ["heads", "incidents"] },
  "/spreads": { path: "admin/market", keys: ["heads"] },
  "/market-data": { path: "admin/market", keys: ["heads", "incidents"] },
  "/exposure": { path: "admin/dealing/exposure", keys: ["rows"] },
  "/dealing-pandl": { path: "admin/dealing/exposure", keys: ["rows"] },
  "/risk": { path: "admin/risk", keys: ["rows"] },
  "/reports": { path: "admin/reconciliation", keys: [] },
  "/deposits-and-withdrawals": { path: "admin/operations", keys: ["operations"] },
  "/audit-logs": { path: "admin/audit-events", keys: ["events"] },
  "/staff-permissions": { path: "admin/users", keys: ["users"] },
};

export function AdminWorkspace({ page }: { page: string }) {
  const [filter, setFilter] = useState("");
  const [customerSearch,setCustomerSearch]=useState("");
  const [customerQuery,setCustomerQuery]=useState("");
  const [customerCursor,setCustomerCursor]=useState("");
  const [sessionError, setSessionError] = useState("");
  const authority = page === "/pricing";
  const positions = page === "/positions" || page === "/internal-dealing-book";
  const view = Object.hasOwn(adminViews, page) ? adminViews[page] : adminViews["/"];
  const path = page==="/customers" ? view.path+"?"+new URLSearchParams({search:customerQuery,
    ...(customerCursor ? {before:customerCursor} : {})})
    : authority && filter ? `admin/trading-authority/instruments/${encodeURIComponent(filter)}` : positions && filter ? `admin/dealing/instruments/${encodeURIComponent(filter)}/${page === "/positions" ? "positions" : "history"}` : view.path;
  const { data, reload } = useData(path);
  const treasury = useData(page === "/deposits-and-withdrawals" ? "admin/crypto/withdrawals" : "");
  const deposits=useData(page==="/deposits-and-withdrawals" ? "admin/crypto/deposits" : "");
  const automation = useData(page === "/orders" || page === "/risk" ? "admin/trade-automation" : "",3000);
  const [withdrawalReview,setWithdrawalReview]=useState<Row>();
  if (data.status === 401) return <DemoSignIn staff done={reload} />;
  const keyList = authority && filter ? ["versions"] : positions && filter ? ["rows"] : view.keys;
  return <div className="stack">
    <div className="flow"><Button variant="outline" onClick={reload}>Refresh</Button><Button variant="outline" onClick={() => {
      void request("auth/logout", {}).then(reload, error => setSessionError(error.message));
    }}>Sign out</Button></div>
    {sessionError && <State title={sessionError} error />}
    {page==="/customers" && <form className="flow" onSubmit={event=>{
      event.preventDefault();setCustomerQuery(customerSearch.trim());setCustomerCursor("");
    }}><label className="field">Search customers<input value={customerSearch} maxLength={120}
      onChange={event=>setCustomerSearch(event.target.value)} /></label>
      <Button type="submit">Search</Button>
      {customerCursor && <Button type="button" variant="outline" onClick={()=>setCustomerCursor("")}>First page</Button>}
      {typeof data.value?.nextCursor==="string" && <Button type="button" variant="outline"
        onClick={()=>setCustomerCursor(String(data.value?.nextCursor))}>Next page</Button>}
    </form>}
    {page==="/accounts" && data.value && <Panel title="Account restrictions">
      <ActionForm label="Record account status" fields={[{name:"id",label:"Account ID"},
        {name:"status",label:"Status (active or restricted)",pattern:"active|restricted"},{name:"reason",label:"Reason"}]}
        run={async ({id,...values})=>{
          await request(`admin/accounts/${encodeURIComponent(id)}/status`,values,undefined,"PATCH");reload();return "Account status recorded.";
        }} />
    </Panel>}
    {page==="/verification" && data.value && <Panel title="Manual identity review · Local test">
      <ActionForm label="Delete expired document" fields={[{name:"id",label:"Expired submission ID"}]} run={async ({id})=>{
        await request(`admin/identity/${encodeURIComponent(id)}/delete-expired`,{});reload();return "Expired document deleted. Review and audit history retained.";
      }} />
      <ActionForm label="Download submitted test PDF" fields={[{name:"id",label:"Verification submission ID"}]} run={async ({id})=>{
        const evidence=await request(`admin/identity/${encodeURIComponent(id)}/document`);
        const bytes=Uint8Array.from(atob(String(evidence.document)),c=>c.charCodeAt(0));
        const url=URL.createObjectURL(new Blob([bytes],{type:"application/octet-stream"}));
        const link=document.createElement("a");
        link.href=url;link.download="verification-"+id+".pdf";link.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
        return "Download requested. Document access was audited.";
      }} />
      <ActionForm label="Record identity review" fields={[{name:"id",label:"Submission ID to review"},
        {name:"decision",label:"Decision (approved, rejected or more_information)",pattern:"approved|rejected|more_information"},
        {name:"feedback",label:"Feedback to customer"}]} run={async ({id,...values})=>{
          await request(`admin/identity/${encodeURIComponent(id)}/review`,values);reload();return "Staff review recorded.";
        }} />
    </Panel>}
    {(page === "/orders" || page === "/risk") && <Panel title="Trade automation">
      <Readout data={automation.data}>{value=><>
        <Records label="Worker health" rows={[value.worker as Row]} />
        <Records label="Worker failure history" rows={rowsFrom(value,"failures")} fields={["work_type","work_id","error_code","occurred_at"]} />
        <Records label="Event consumer lag" rows={rowsFrom(value.queue as Row ?? {},"lag")} fields={["stream","subject","head","checkpoint","outstanding","oldest_unprocessed_at"]} />
        <Records label="Event processing exceptions" rows={rowsFrom(value.queue as Row ?? {},"failures")} fields={["stream","subject","sequence","reason","recovered","occurred_at"]} />
        <Records label="Pending and protective instructions" rows={rowsFrom(value,"instructions")} fields={["id","account_id","instrument_id","kind","status","reason","order_id"]} />
        <Records label="Automation events" rows={rowsFrom(value,"events")} fields={["instruction_id","status","reason","quote_id","order_id"]} />
        <Records label="Account risk events" rows={rowsFrom(value,"risk")} fields={["account_id","status","evidence","order_id"]} />
      </>}</Readout>
    </Panel>}
    {page === "/deposits-and-withdrawals" && <Panel title="Native deposits · LOCAL TEST">
      <Readout data={deposits.data}>{value=><Records label="Native deposit monitoring" rows={rowsFrom(value,"deposits")}
        fields={["id","account_id","network","tx_hash","transfer_index","atomic_units","confirmations","required_confirmations","status","operation_id"]} />}</Readout>
    </Panel>}
    {page === "/deposits-and-withdrawals" && <Panel title="Native withdrawals · LOCAL TEST">
      <Readout data={treasury.data}>{value=><Records label="Native withdrawal queue" rows={rowsFrom(value,"withdrawals")}
        fields={["id","network","destination","atomic_units","reserved_amount","currency","status"]} />}</Readout>
      <ActionForm label="Prepare exact withdrawal review" fields={[{name:"id",label:"Withdrawal ID"}]}
        run={async ({id})=>{
          setWithdrawalReview(undefined);
          setWithdrawalReview(await request(`admin/crypto/withdrawals/${encodeURIComponent(id)}/review`,{}));
          return "Check the network, recipient, amount and maximum fee before approving.";
        }} />
      {withdrawalReview && <>
        <Records label="Exact withdrawal review" rows={[withdrawalReview]}
          fields={["customerId","accountId","assetVersion","network","chainId","destination","units","fee","from","nonce",
            "gasLimit","gasPrice","transactionTo","transactionValue","transactionData"]} />
        <ActionForm label="Approve this exact withdrawal" fields={[{name:"confirmation",label:"Type APPROVE",pattern:"APPROVE"}]}
          run={async ()=>{
            const result=await request(`admin/crypto/withdrawals/${withdrawalReview.id}/decision`,{
              decision:"approved",reviewId:withdrawalReview.reviewId,
            });
            treasury.reload();setWithdrawalReview(undefined);return `Withdrawal ${show(result.status)}`;
          }} />
      </>}
      <ActionForm label="Reject withdrawal" fields={[{name:"id",label:"Withdrawal ID"}]} run={async ({id})=>{
        const result=await request(`admin/crypto/withdrawals/${encodeURIComponent(id)}/decision`,{decision:"rejected"});
        setWithdrawalReview(undefined);
        treasury.reload();return `Withdrawal ${show(result.status)}`;
      }} />
      <ActionForm label="Process approved withdrawal" fields={[{name:"id",label:"Approved withdrawal ID"}]}
        run={async ({id})=>{
          const result=await request(`admin/crypto/withdrawals/${encodeURIComponent(id)}/process`,{});
          treasury.reload();return `Broadcast accepted · ${show(result.hash)}`;
        }} />
    </Panel>}
    {(positions || authority) && <Panel title="Instrument lookup"><ActionForm label="Load instrument records" fields={[{ name: "instrument", label: "Instrument ID" }]} run={async values => {
      setFilter(values.instrument.trim()); return "Instrument filter applied.";
    }} /></Panel>}
    <Readout data={data}>{value => <>
      {keyList.length ? keyList.map(key => <Panel title={key === "rows" ? "Demo records" : key} key={key}>
        <Records label={key} rows={rowsFrom(value,key)} />
      </Panel>) : <Panel title="Demo reconciliation"><Records label="Reconciliation" rows={[value]} /></Panel>}
      {value.valuation !== undefined && <p className="fine">Monetary valuation requires an approved policy.</p>}
      {page === "/risk" && <p className="fine">Rule alerts and enforcement await approved risk policy. Feed alerts are available in Market data.</p>}
    </>}</Readout>
    {authority && <div className="stack">
      <Panel title="Propose trading authority · Catalog role"><ActionForm label="Propose version" fields={[
        { name:"instrument",label:"Instrument ID" }, { name:"kind",label:"Specification, entitlement, execution or risk" },
        { name:"effectiveFrom",label:"Effective from (ISO 8601)" }, { name:"effectiveTo",label:"Effective to (ISO 8601)" },
        { name:"terms",label:"Policy terms (JSON object)" },
      ]} run={async ({instrument,kind,effectiveFrom,effectiveTo,terms}) => {
        const result = await request(`admin/trading-authority/instruments/${encodeURIComponent(instrument) }`, {
          kind,effectiveFrom,effectiveTo,terms:JSON.parse(terms),
        });
        reload();
        return `Proposal recorded · ${show(result.id)}`;
      }} /></Panel>
      <Panel title="Review and activation"><ActionForm label="Record decision" fields={[
        { name:"id",label:"Version ID" }, { name:"action",label:"Review, activate or retire" },
        { name:"reason",label:"Decision reason or evidence reference" },
      ]} run={async ({id,action,reason}) => {
        if (!["review","activate","retire"].includes(action)) throw new Error("Enter review, activate or retire");
        const result = await request(`admin/trading-authority/versions/${encodeURIComponent(id)}/${action}`, {reason});
        reload();
        return `Version ${show(result.status)}`;
      }} /></Panel>
    </div>}
    {page === "/spreads" && data.status !== 401 && <div className="stack">
      <Panel title="Propose demo spread · Catalog role"><ActionForm label="Propose policy" fields={[
        { name: "instrument", label: "Instrument ID" }, { name: "providerSymbol", label: "Replay source symbol" },
        { name: "provider", label: "Source (sourced-replay or kraken-spot)", pattern:"sourced-replay|kraken-spot" },
        { name: "tick", label: "Approved price tick" }, { name: "spreadTicks", label: "Approved spread floor in ticks" },
        { name: "maxSpreadTicks", label: "Approved spread cap in ticks (0 for fixed width)", pattern:"[0-9]+" },
        { name: "maxAgeMs", label: "Approved maximum quote age in milliseconds" },
        { name: "futureSkewMs", label: "Approved future timestamp tolerance in milliseconds" },
        { name: "maxMoveBps", label: "Approved maximum midpoint move in basis points" },
        { name: "recoveryTicks", label: "Approved consecutive recovery observations" },
      ]} run={async values => {
        const { instrument, providerSymbol, provider, tick, maxSpreadTicks, ...rules } = values;
        const result = await request(`admin/market/instruments/${encodeURIComponent(instrument)}/policies`, {
          providerSymbol, provider, tick, ...Object.fromEntries(Object.entries(rules).map(([key, value]) => [key, Number(value)])),
          ...(Number(maxSpreadTicks)>0 ? {maxSpreadTicks:Number(maxSpreadTicks)} : {}),
        });
        return `Proposal recorded · ${show(result.id)}`;
      }} /></Panel>
      <Panel title="Approve demo spread · Operations role"><ActionForm label="Approve policy" fields={[
        { name: "id", label: "Policy ID" }, { name: "reason", label: "Approval evidence reference" },
      ]} run={async ({ id, reason }) => {
        const result = await request(`admin/market/policies/${encodeURIComponent(id)}/approval`, { reason });
        reload(); return `Policy ${show(result.status)}`;
      }} /></Panel>
    </div>}
  </div>;
}

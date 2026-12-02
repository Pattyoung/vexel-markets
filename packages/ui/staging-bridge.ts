const tokenPattern=/^[a-zA-Z0-9_-]{43}$/;
const accountPattern=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const accessCookie="vexel_stage_access";
const refreshCookie="vexel_stage_refresh";

export function stagingBridgeEnabled() {
  return process.env.NODE_ENV==="development" &&
    /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(process.env.VEXEL_LOCAL_STAGING_GATEWAY ?? "");
}

export async function stagingBridge(request:Request,parts:string[]) {
  const url=new URL(request.url);
  const route=parts.join("/");
  const post=request.method==="POST";
  const respond=(status:number,body:unknown)=>Response.json(body,{status,headers:{"Cache-Control":"no-store"}});
  if (!stagingBridgeEnabled() || url.hostname!=="localhost" || !["3101","3102"].includes(url.port))
    return respond(404,{status:"staging_unavailable"});
  if (post && request.headers.get("origin")!==url.origin) return respond(403,{status:"forbidden"});
  const cookies=new Map(request.headers.get("cookie")?.split(";").map(pair=>{
    const [key,value]=pair.trim().split("=",2);return [key,value];
  }));
  const access=cookies.get(accessCookie) ?? "",refresh=cookies.get(refreshCookie) ?? "";
  const base=process.env.VEXEL_LOCAL_STAGING_GATEWAY!;
  const upstream=(path:string,method="GET",payload?:string,credential=access)=>fetch(base+path,{
    method,body:payload,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(10000),
    headers:{...(tokenPattern.test(credential)?{Authorization:"Bearer "+credential}:{}),...(payload?{"Content-Type":"application/json"}:{})},
  });
  const sessionCookies=(response:Response,accessToken:string,refreshToken:string,retain:boolean)=>{
    for (const [name,value] of [[accessCookie,accessToken],[refreshCookie,refreshToken]]) {
      response.headers.append("Set-Cookie",`${name}=${value}; Path=/api/staging; HttpOnly; SameSite=Strict; Max-Age=${retain?604800:0}`);
    }
    return response;
  };
  try {
    const health=await upstream("/readiness","GET",undefined,"");
    if (!health.ok || (await health.json()).environment!=="staging_test") return respond(503,{status:"staging_unavailable"});
    if (post && route==="auth/logout") {
      const result=await upstream("/v1/live/auth/logout","POST","{}");
      return sessionCookies(respond(result.status,{status:result.ok?"logged_out":"logout_unconfirmed"}),"","",false);
    }
    if (!post && route==="session") {
      if (!tokenPattern.test(access)) return respond(401,{status:"authentication_required"});
      const result=await upstream("/v1/live/security/sessions");
      if (!result.ok) return respond(result.status,{status:"session_unavailable"});
      const identity=await result.json();
      const current=identity.sessions?.find((row:{current:boolean})=>row.current);
      if (identity.environment!=="staging_test" || !current) return respond(401,{status:"session_unavailable"});
      return respond(200,{accessToken:access,expiresIn:Math.max(1,Math.floor((Date.parse(current.accessExpires)-Date.now())/1000))});
    }
    const authentication=post && /^(auth\/(login|register|verify|reset|reset-confirm|refresh|recover-mfa)|security\/mfa\/(setup|confirm|recovery-codes))$/.test(route);
    const account=parts.length===3 && parts[0]==="accounts" && accountPattern.test(parts[1]) &&
      ["valuation","positions","instructions","history","transactions","leverage"].includes(parts[2]);
    const accountChange=post && (route==="accounts" || (parts.length===3 && parts[0]==="accounts" && accountPattern.test(parts[1]) &&
      ["deactivate","leverage"].includes(parts[2])));
    if (!authentication && !accountChange && (post || (!account && !["accounts","account-products","instruments","profile","security/sessions"].includes(route)))) {
      if (!(post && parts.length===4 && parts[0]==="security" && parts[1]==="sessions" && accountPattern.test(parts[2]) && parts[3]==="revoke"))
        return respond(404,{status:"not_found"});
    }
    let body: string|undefined;
    if (post) {
      const reader=request.body?.getReader();
      if (reader) {
        try {
          let size=0;
          const decoder=new TextDecoder();
          body="";
          while (true) {
            const {done,value}=await reader.read();
            if (done) break;
            size+=value.length;
            if (size>4096) {void reader.cancel().catch(()=>{});return respond(413,{status:"invalid_body"});}
            body+=decoder.decode(value,{stream:true});
          }
          body+=decoder.decode();
        } finally {reader.releaseLock();}
      }
      if (route==="auth/refresh") {
        if (url.port!=="3102") return respond(404,{status:"not_found"});
        if (!tokenPattern.test(refresh)) return respond(401,{status:"authentication_required"});
        body=JSON.stringify({refreshToken:refresh});
      }
    }
    const result=await upstream("/v1/live/"+route,post?"POST":"GET",body);
    const payload=await result.json();
    if (result.ok && (route==="auth/login" || route==="auth/refresh")) {
      if (!tokenPattern.test(payload.accessToken) || !tokenPattern.test(payload.refreshToken))
        return respond(502,{status:"session_unavailable"});
      return sessionCookies(respond(200,{accessToken:payload.accessToken,expiresIn:payload.expiresIn}),
        payload.accessToken,payload.refreshToken,true);
    }
    if ((route==="security/mfa/confirm" || (route==="auth/recover-mfa" && Array.isArray(payload.recoveryCodes))) && result.ok)
      return sessionCookies(respond(result.status,payload),"","",false);
    return respond(result.status,payload);
  } catch {return respond(503,{status:"staging_unavailable"});}
}

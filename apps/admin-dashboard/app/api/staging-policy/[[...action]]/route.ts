import type { NextRequest } from "next/server";

const actions=new Set(["propose","review","reject","return","finance","activate","retire","suspend","resume"]);
type Context={params:Promise<{action?:string[]}>};

async function forward(request:NextRequest, context:Context) {
  const {action=[]}=await context.params;
  const inspect=request.method==="GET" && action.length===1 && ["accounts","mfa-events","leverage"].includes(action[0]);
  const classify=request.method==="POST" && action.length===1 && action[0]==="jurisdiction";
  const accountReview=request.method==="POST" && action.length===3 && action[0]==="accounts" &&
    /^[a-f\d-]{36}$/i.test(action[1]) && ["review","leverage"].includes(action[2]);
  if (!inspect && !accountReview && !classify && (request.method==="GET" ? action.length!==0 : action.length!==1 || !actions.has(action[0])))
    return Response.json({status:"not_found"},{status:404});
  const authorization=request.headers.get("authorization");
  const endpoint=process.env.VEXEL_STAFF_STAGING_API_URL;
  if (!authorization) return Response.json({status:"authentication_required"},{status:401});
  if (!endpoint) return Response.json({status:"staging_gateway_unavailable"},{status:503});
  if (Number(request.headers.get("content-length") ?? 0)>16000) return Response.json({status:"invalid_body"},{status:413});
  try {
    const body=request.method==="POST" ? await request.text() : undefined;
    if (body && Buffer.byteLength(body)>16000) return Response.json({status:"invalid_body"},{status:413});
    const resource=accountReview ? "staging-accounts/"+action[1]+"/"+action[2] : inspect || classify ? "staging-"+action[0]
      : "staging-policy"+(action.length ? "/"+action[0] : "");
    const url=new URL("/v1/live/operations/"+resource,endpoint);
    const result=await fetch(url,{method:request.method,headers:{Authorization:authorization,"Content-Type":"application/json"},
      body,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(10000)});
    return new Response(result.body,{status:result.status,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
  } catch {
    return Response.json({status:"staging_gateway_unavailable"},{status:503});
  }
}

export const GET=forward;
export const POST=forward;

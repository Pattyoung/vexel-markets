import type { DeliverChallenge } from "./customer-auth";

export function mailRelay(address?:string,bearer?:string):DeliverChallenge|undefined{
  if (!address && !bearer) return;
  const endpoint=address ? new URL(address) : undefined;
  if (!endpoint || endpoint.protocol!=="https:" || endpoint.username || endpoint.password || !bearer) {
    throw new Error("Mail relay requires an HTTPS endpoint and scoped token");
  }
  return async(email,purpose,token)=>{
    const response=await fetch(endpoint,{method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+bearer},body:JSON.stringify({email,purpose,token})});
    if (!response.ok) throw new Error("Challenge delivery unavailable");
    await response.body?.cancel();
  };
}

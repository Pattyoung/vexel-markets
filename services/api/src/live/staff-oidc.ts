import { createPublicKey,verify } from "node:crypto";
import type { VerifyExternalIdentity } from "./customer-auth";

type Options={issuer:string;audience:string;jwksUrl:string;mfaAcr:string};

export function staffOidc(options:Options,fetchKeys:typeof fetch=fetch):VerifyExternalIdentity {
  const issuer=new URL(options.issuer),endpoint=new URL(options.jwksUrl);
  if (issuer.protocol!=="https:" || endpoint.protocol!=="https:" || issuer.username || endpoint.username ||
    !options.audience || !options.mfaAcr) throw new Error("Verified staff OIDC configuration required");
  let cache:{until:number;keys:Map<string,ReturnType<typeof createPublicKey>>}|undefined;
  let refresh:Promise<void>|undefined;
  async function publicKeys(){
    if (!cache || cache.until<=Date.now()) {
      refresh??=(async()=>{
        const response=await fetchKeys(endpoint,{redirect:"error",signal:AbortSignal.timeout(4000)});
        if (!response.ok) throw new Error("Staff JWKS unavailable");
        const text=await response.text();
        if (text.length>65536) throw new Error("Staff JWKS too large");
        const payload=JSON.parse(text);
        if (!Array.isArray(payload.keys) || payload.keys.length>64) throw new Error("Invalid staff JWKS");
        const keys=new Map<string,ReturnType<typeof createPublicKey>>();
        for (const jwk of payload.keys) {
          if (!jwk || typeof jwk.kid!=="string" || jwk.kty!=="RSA" || (jwk.use && jwk.use!=="sig") ||
            (jwk.alg && jwk.alg!=="RS256")) continue;
          if (keys.has(jwk.kid)) throw new Error("Duplicate staff key");
          const key=createPublicKey({key:jwk,format:"jwk"});
          if (key.asymmetricKeyType==="rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0)>=2048) keys.set(jwk.kid,key);
        }
        cache={until:Date.now()+60000,keys};
      })().finally(()=>{refresh=undefined;});
      await refresh;
    }
    return cache!.keys;
  }

  return async token=>{
    try {
      const parts=token.split(".");
      if (parts.length!==3 || token.length>8192 || !parts.every(part=>/^[A-Za-z0-9_-]+$/.test(part))) return;
      const header=JSON.parse(Buffer.from(parts[0],"base64url").toString("utf8"));
      const claims=JSON.parse(Buffer.from(parts[1],"base64url").toString("utf8"));
      const now=Math.floor(Date.now()/1000);
      const audience=Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (header.alg!=="RS256" || typeof header.kid!=="string" || header.crit!==undefined ||
        claims.iss!==options.issuer || !audience.includes(options.audience) ||
        (audience.length>1 && claims.azp!==options.audience) ||
        !Number.isSafeInteger(claims.exp) || claims.exp<=now ||
        !Number.isSafeInteger(claims.iat) || claims.iat>now || claims.exp-claims.iat>3600 ||
        (claims.nbf!==undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf>now)) ||
        claims.acr!==options.mfaAcr || typeof claims.sub!=="string" || !claims.sub || claims.sub.length>255) return;
      const key=(await publicKeys()).get(header.kid);
      if (!key || !verify("RSA-SHA256",Buffer.from(parts[0]+"."+parts[1]),key,Buffer.from(parts[2],"base64url"))) return;
      return {issuer:claims.iss,subject:claims.sub,staffOnly:true};
    } catch {return;}
  };
}

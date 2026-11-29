import { generateKeyPairSync,sign } from "node:crypto";
import { staffOidc } from "../src/live/staff-oidc";

test("accepts only a signed, current staff token with the configured issuer, audience and MFA assurance",async()=>{
  const {publicKey,privateKey}=generateKeyPairSync("rsa",{modulusLength:2048});
  const options={issuer:"https://id.example.test",audience:"vexel-operations",jwksUrl:"https://id.example.test/keys",mfaAcr:"mfa-assured"};
  const keys=jest.fn(async()=>new Response(JSON.stringify({keys:[{...publicKey.export({format:"jwk"}),kid:"fixture",alg:"RS256"}]})));
  const verifier=staffOidc(options,keys);
  const now=Math.floor(Date.now()/1000);
  const claims={iss:options.issuer,sub:"verified-staff",aud:options.audience,acr:options.mfaAcr,iat:now-30,exp:now+60};
  const token=(override:object={},algorithm="RS256")=>{
    const header=Buffer.from(JSON.stringify({alg:algorithm,kid:"fixture"})).toString("base64url");
    const body=Buffer.from(JSON.stringify({...claims,...override})).toString("base64url");
    return header+"."+body+"."+sign("RSA-SHA256",Buffer.from(header+"."+body),privateKey).toString("base64url");
  };
  await expect(verifier(token())).resolves.toEqual({issuer:options.issuer,subject:"verified-staff",staffOnly:true});
  await expect(verifier(token({exp:now-1}))).resolves.toBeUndefined();
  await expect(verifier(token({acr:"password-only"}))).resolves.toBeUndefined();
  await expect(verifier(token({iss:"https://different.example.test"}))).resolves.toBeUndefined();
  await expect(verifier(token({aud:"another-service"}))).resolves.toBeUndefined();
  await expect(verifier(token({},"none"))).resolves.toBeUndefined();
  await expect(verifier(token().split(".").slice(0,2).join(".")+".aW52YWxpZA")).resolves.toBeUndefined();
  expect(keys).toHaveBeenCalledTimes(1);
});

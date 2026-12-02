import { createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID,scrypt,timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Pool,PoolClient } from "pg";
import { Secret,TOTP } from "otpauth";

const derive=promisify(scrypt);
const token=()=>randomBytes(32).toString("base64url");
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
const validToken=(value:string)=>/^[A-Za-z0-9_-]{43}$/.test(value);
const validEmail=(value:string)=>value.length<=254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const validPassword=(value:string)=>value.length>=12 && value.length<=128;
const validRecovery=(value:string)=>/^[a-f0-9]{32}$/.test(value);
const makeRecoveryCodes=()=>Array.from({length:10},()=>randomBytes(16).toString("hex"));
export type DeliverChallenge=(email:string,purpose:"verify"|"reset",token:string)=>Promise<void>;
export type VerifyExternalIdentity=(token:string)=>Promise<{issuer:string;subject:string;staffOnly?:boolean}|undefined>;
export type LivePrincipal={id:string;role:string};
export class CustomerAuth {
  constructor(private readonly pool:Pool,private readonly deliver?:DeliverChallenge,
    private readonly verifyExternal?:VerifyExternalIdentity,private readonly mfaKey?:Buffer) {}

  private async transaction<T>(operation:(client:PoolClient)=>Promise<T>){
    const client=await this.pool.connect();
    let discard=false;
    try {
      await client.query("BEGIN");
      const result=await operation(client);
      await client.query("COMMIT");
      return result;
    } catch(error) {
      try { await client.query("ROLLBACK"); } catch { discard=true; }
      throw error;
    } finally { client.release(discard); }
  }

  private audit(client:Pool|PoolClient,id:string|null,event:string,correlation:string) {
    return client.query("INSERT INTO vexel_live.security_events(identity_id,event,correlation_id) VALUES($1,$2,$3)",
      [id,event,correlation]);
  }

  async allow(bucket:string,limit:number) {
    const {rows:[row]}=await this.pool.query(`INSERT INTO vexel_live.identity_throttle AS t VALUES($1,1,clock_timestamp()+interval '15 minutes')
      ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN t.until<=clock_timestamp() THEN 1 ELSE least(t.attempts+1,10000) END,
      until=CASE WHEN t.until<=clock_timestamp() THEN clock_timestamp()+interval '15 minutes' ELSE t.until END
      RETURNING attempts`,[digest(bucket)]);
    return row.attempts<=limit;
  }

  private async hash(password:string,salt=randomBytes(16).toString("hex")) {
    return salt+":"+(await derive(password,salt,64) as Buffer).toString("hex");
  }

  private async challenge(client:PoolClient,id:string,purpose:"verify"|"reset") {
    const code=token();
    await client.query("UPDATE vexel_live.identity_challenges SET used=true WHERE identity_id=$1 AND purpose=$2 AND NOT used",[id,purpose]);
    await client.query(`INSERT INTO vexel_live.identity_challenges(digest,identity_id,purpose,expires)
      VALUES($1,$2,$3,clock_timestamp()+CASE WHEN $3='verify' THEN interval '24 hours' ELSE interval '30 minutes' END)`,
    [digest(code),id,purpose]);
    return code;
  }

  async register(email:string,password:string,correlation:string) {
    if (!this.deliver) return "delivery_unavailable";
    if (!validEmail(email) || !validPassword(password)) return "invalid_input";
    email=email.toLowerCase();
    if (!await this.allow("register:"+email,5)) return "rate_limited";
    const passwordHash=await this.hash(password);
    const challenge=await this.transaction(async client=>{
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74032901))",[email]);
      const {rows:[existing]}=await client.query("SELECT identity_id,verified FROM vexel_live.credentials WHERE email=$1",[email]);
      if (existing) {
        if (existing.verified) return;
        return this.challenge(client,existing.identity_id,"verify");
      }
      const id=randomUUID();
      await client.query("INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES($1,'vexel-local',$1::uuid::text,'customer')",[id]);
      await client.query("INSERT INTO vexel_live.credentials(identity_id,email,password_hash) VALUES($1,$2,$3)",[id,email,passwordHash]);
      await this.audit(client,id,"registered",correlation);
      return this.challenge(client,id,"verify");
    });
    if (challenge) await this.deliver(email,"verify",challenge);
    return "accepted";
  }

  async reset(email:string,correlation:string) {
    if (!this.deliver) return "delivery_unavailable";
    if (!validEmail(email)) return "accepted";
    email=email.toLowerCase();
    if (!await this.allow("reset:"+email,5)) return "rate_limited";
    const code=await this.transaction(async client=>{
      const {rows:[credential]}=await client.query("SELECT identity_id FROM vexel_live.credentials WHERE email=$1 AND verified FOR UPDATE",[email]);
      if (!credential) return;
      await this.audit(client,credential.identity_id,"reset_requested",correlation);
      return this.challenge(client,credential.identity_id,"reset");
    });
    if (code) await this.deliver(email,"reset",code);
    return "accepted";
  }

  async confirm(code:string,purpose:"verify"|"reset",password:string,correlation:string) {
    if (!validToken(code) || !validPassword(password)) return false;
    const passwordHash=purpose==="reset" ? await this.hash(password) : null;
    return this.transaction(async client=>{
      // Credentials precede challenge and session locks across password changes and login.
      const {rows:[credential]}=await client.query(`SELECT c.identity_id,c.password_hash FROM vexel_live.credentials c JOIN vexel_live.identity_challenges h
        USING(identity_id) WHERE h.digest=$1 AND h.purpose=$2 FOR UPDATE OF c`,[digest(code),purpose]);
      if (!credential) return false;
      if (purpose==="verify") {
        const expected=Buffer.from(credential.password_hash);
        const actual=Buffer.from(await this.hash(password,credential.password_hash.split(":")[0]));
        if (expected.length!==actual.length || !timingSafeEqual(expected,actual)) return false;
      }
      const used=await client.query(`UPDATE vexel_live.identity_challenges SET used=true WHERE digest=$1 AND purpose=$2
        AND NOT used AND expires>clock_timestamp() RETURNING identity_id`,[digest(code),purpose]);
      if (!used.rowCount) return false;
      await client.query("UPDATE vexel_live.credentials SET verified=true,password_hash=coalesce($2,password_hash) WHERE identity_id=$1",
        [credential.identity_id,passwordHash]);
      if (purpose==="reset") await client.query("UPDATE vexel_live.sessions SET revoked=true WHERE identity_id=$1",[credential.identity_id]);
      await this.audit(client,credential.identity_id,purpose==="verify" ? "email_verified" : "password_reset",correlation);
      return true;
    });
  }

  private seal(secret:string) {
    const iv=randomBytes(12);
    const cipher=createCipheriv("aes-256-gcm",this.mfaKey!,iv);
    return Buffer.concat([iv,cipher.update(secret,"utf8"),cipher.final(),cipher.getAuthTag()]).toString("base64");
  }

  private open(sealed:string) {
    const buffer=Buffer.from(sealed,"base64");
    const cipher=createDecipheriv("aes-256-gcm",this.mfaKey!,buffer.subarray(0,12));
    cipher.setAuthTag(buffer.subarray(-16));
    return Buffer.concat([cipher.update(buffer.subarray(12,-16)),cipher.final()]).toString("utf8");
  }

  private totp(email:string,secret:string) {
    return new TOTP({issuer:"Vexel Markets",label:email,secret:Secret.fromBase32(secret),algorithm:"SHA1",digits:6,period:30});
  }

  async mfaEnrollment(actor:LivePrincipal,password:string,correlation:string) {
    if (!this.mfaKey || !validPassword(password) || !await this.allow("mfa-setup:"+actor.id,5)) return;
    return this.transaction(async client=>{
      const {rows:[row]}=await client.query(`SELECT email,password_hash FROM vexel_live.credentials
        WHERE identity_id=$1 AND mfa_secret IS NULL AND verified FOR UPDATE`,[actor.id]);
      if (!row) return;
      const expected=Buffer.from(row.password_hash);
      const actual=Buffer.from(await this.hash(password,row.password_hash.split(":")[0]));
      if (expected.length!==actual.length || !timingSafeEqual(expected,actual)) return;
      const secret=new Secret({size:20}).base32;
      await client.query(`UPDATE vexel_live.credentials SET mfa_pending=$2,mfa_pending_until=clock_timestamp()+interval '10 minutes'
        WHERE identity_id=$1`,[actor.id,this.seal(secret)]);
      await this.audit(client,actor.id,"mfa_enrollment_started",correlation);
      return {otpUri:this.totp(row.email,secret).toString()};
    });
  }

  async confirmMfa(actor:LivePrincipal,code:string,correlation:string) {
    if (!this.mfaKey || !/^\d{6}$/.test(code) || !await this.allow("mfa-confirm:"+actor.id,10)) return;
    return this.transaction(async client=>{
      const {rows:[row]}=await client.query(`SELECT email,mfa_pending FROM vexel_live.credentials
        WHERE identity_id=$1 AND mfa_secret IS NULL AND mfa_pending_until>clock_timestamp() FOR UPDATE`,[actor.id]);
      const timestamp=Date.now();
      const offset=row?.mfa_pending ? this.totp(row.email,this.open(row.mfa_pending)).validate({token:code,window:1,timestamp}) : null;
      if (offset===null) return;
      const recoveryCodes=makeRecoveryCodes();
      await client.query(`UPDATE vexel_live.credentials SET mfa_secret=mfa_pending,mfa_pending=NULL,mfa_pending_until=NULL,
        last_mfa_step=$2,recovery_digests=$3 WHERE identity_id=$1`,
      [actor.id,Math.floor(timestamp/30000)+offset,recoveryCodes.map(digest)]);
      await client.query("UPDATE vexel_live.sessions SET revoked=true WHERE identity_id=$1",[actor.id]);
      await this.audit(client,actor.id,"mfa_enabled",correlation);
      return {recoveryCodes};
    });
  }

  async recoverMfa(email:string,password:string,recoveryCode:string,otp:string,correlation:string) {
    email=email.toLowerCase();
    if (!this.mfaKey || !validEmail(email) || !validPassword(password) || !validRecovery(recoveryCode)
      || !await this.allow("mfa-recovery:"+email,5)) return;
    return this.transaction(async client=>{
      const {rows:[credential]}=await client.query(`SELECT c.* FROM vexel_live.credentials c JOIN vexel_live.identities i
        ON i.id=c.identity_id WHERE c.email=$1 AND c.verified AND i.role='customer' FOR UPDATE OF c`,[email]);
      const [salt,expected]=(credential?.password_hash ?? ("0".repeat(32)+":"+"0".repeat(128))).split(":");
      const calculated=(await this.hash(password,salt)).split(":")[1];
      if (expected.length!==calculated.length || !timingSafeEqual(Buffer.from(expected),Buffer.from(calculated))
        || !credential?.mfa_secret || !credential.recovery_digests.includes(digest(recoveryCode))) {
        await this.audit(client,credential?.identity_id ?? null,"mfa_recovery_denied",correlation);
        return;
      }
      if (!otp) {
        const secret=new Secret({size:20}).base32;
        await client.query(`UPDATE vexel_live.credentials SET mfa_pending=$2,
          mfa_pending_until=clock_timestamp()+interval '10 minutes' WHERE identity_id=$1`,[credential.identity_id,this.seal(secret)]);
        await this.audit(client,credential.identity_id,"mfa_recovery_started",correlation);
        return {otpUri:this.totp(email,secret).toString()};
      }
      const timestamp=Date.now();
      const offset=credential.mfa_pending && credential.mfa_pending_until>new Date() && /^\d{6}$/.test(otp)
        ? this.totp(email,this.open(credential.mfa_pending)).validate({token:otp,window:1,timestamp}) : null;
      if (offset===null) {
        await this.audit(client,credential.identity_id,"mfa_recovery_denied",correlation);return;
      }
      const recoveryCodes=makeRecoveryCodes();
      await client.query(`UPDATE vexel_live.credentials SET mfa_secret=mfa_pending,mfa_pending=NULL,mfa_pending_until=NULL,
        last_mfa_step=$2,recovery_digests=$3 WHERE identity_id=$1`,
      [credential.identity_id,Math.floor(timestamp/30000)+offset,recoveryCodes.map(digest)]);
      await client.query("UPDATE vexel_live.sessions SET revoked=true WHERE identity_id=$1",[credential.identity_id]);
      await this.audit(client,credential.identity_id,"mfa_recovered",correlation);
      return {recoveryCodes};
    });
  }

  async regenerateRecoveryCodes(actor:LivePrincipal,password:string,otp:string,correlation:string) {
    if (!this.mfaKey || !validPassword(password) || !/^\d{6}$/.test(otp)
      || !await this.allow("mfa-regenerate:"+actor.id,5)) return;
    return this.transaction(async client=>{
      const {rows:[credential]}=await client.query("SELECT * FROM vexel_live.credentials WHERE identity_id=$1 AND verified FOR UPDATE",[actor.id]);
      if (!credential?.mfa_secret) return;
      const [salt,expected]=credential.password_hash.split(":");
      const calculated=(await this.hash(password,salt)).split(":")[1];
      const timestamp=Date.now();
      const offset=this.totp(credential.email,this.open(credential.mfa_secret)).validate({token:otp,timestamp,window:1});
      const step=offset===null ? -1 : Math.floor(timestamp/30000)+offset;
      if (expected.length!==calculated.length || !timingSafeEqual(Buffer.from(expected),Buffer.from(calculated))
        || step<=Number(credential.last_mfa_step)) {
        await this.audit(client,actor.id,"mfa_recovery_regeneration_denied",correlation);return;
      }
      const recoveryCodes=makeRecoveryCodes();
      await client.query(`UPDATE vexel_live.credentials SET recovery_digests=$2,last_mfa_step=$3,
        mfa_pending=NULL,mfa_pending_until=NULL WHERE identity_id=$1`,[actor.id,recoveryCodes.map(digest),step]);
      await this.audit(client,actor.id,"mfa_recovery_regenerated",correlation);
      return {recoveryCodes};
    });
  }

  async login(email:string,password:string,correlation:string,otp="") {
    email=email.toLowerCase();
    if (!validEmail(email) || !validPassword(password) || !await this.allow("login:"+email,10)) return;
    return this.transaction(async client=>{
      const {rows:[credential]}=await client.query(`SELECT c.*,i.role FROM vexel_live.credentials c JOIN vexel_live.identities i
        ON i.id=c.identity_id WHERE c.email=$1 FOR UPDATE OF c`,[email]);
      const [salt,expected]=(credential?.password_hash ?? ("0".repeat(32)+":"+"0".repeat(128))).split(":");
      const calculated=(await this.hash(password,salt)).split(":")[1];
      if (expected.length!==calculated.length || !timingSafeEqual(Buffer.from(expected),Buffer.from(calculated))
        || !credential?.verified || credential.role!=="customer") {
        await this.audit(client,credential?.identity_id ?? null,"login_denied",correlation);
        return;
      }
      if (credential.mfa_secret) {
        const timestamp=Date.now();
        const offset=this.mfaKey && /^\d{6}$/.test(otp)
          ? this.totp(email,this.open(credential.mfa_secret)).validate({token:otp,window:1,timestamp}) : null;
        const step=offset===null ? -1 : Math.floor(timestamp/30000)+offset;
        if (step<=Number(credential.last_mfa_step)) {
          await this.audit(client,credential.identity_id,"mfa_denied",correlation);
          return;
        }
        await client.query("UPDATE vexel_live.credentials SET last_mfa_step=$2 WHERE identity_id=$1",[credential.identity_id,step]);
      }
      const accessToken=token(), refreshToken=token();
      await client.query(`INSERT INTO vexel_live.sessions VALUES($1,$2,$3,$4,clock_timestamp()+interval '5 minutes',
        clock_timestamp()+interval '7 days',false)`,[randomUUID(),credential.identity_id,digest(accessToken),digest(refreshToken)]);
      await this.audit(client,credential.identity_id,"login",correlation);
      return {accessToken,refreshToken,expiresIn:300};
    });
  }

  async rotate(refresh:string,correlation:string) {
    if (!validToken(refresh)) return;
    const old=digest(refresh);
    return this.transaction(async client=>{
      const {rows:[session]}=await client.query(`SELECT * FROM vexel_live.sessions
        WHERE (refresh_digest=$1 OR id=(SELECT session_id FROM vexel_live.refresh_history WHERE digest=$1)) FOR UPDATE`,[old]);
      if (!session || session.revoked || session.refresh_expires<=new Date()) return;
      if (session.refresh_digest!==old) {
        await client.query("UPDATE vexel_live.sessions SET revoked=true WHERE id=$1",[session.id]);
        await this.audit(client,session.identity_id,"refresh_reuse",correlation);
        return;
      }
      const accessToken=token(),refreshToken=token();
      await client.query("INSERT INTO vexel_live.refresh_history VALUES($1,$2)",[old,session.id]);
      await client.query(`UPDATE vexel_live.sessions SET access_digest=$2,refresh_digest=$3,access_expires=clock_timestamp()+interval '5 minutes'
        WHERE id=$1`,[session.id,digest(accessToken),digest(refreshToken)]);
      await this.audit(client,session.identity_id,"session_rotated",correlation);
      return {accessToken,refreshToken,expiresIn:300};
    });
  }

  async principal(access:string):Promise<LivePrincipal|undefined>{
    if (!validToken(access)) {
      if (!access || access.length>8192) return;
      const identity=await this.verifyExternal?.(access);
      if (!identity || identity.issuer==="vexel-local") return;
      return (await this.pool.query(`SELECT id,role FROM vexel_live.identities WHERE issuer=$1 AND subject=$2
        AND (NOT $3::boolean OR role<>'customer')`,[identity.issuer,identity.subject,Boolean(identity.staffOnly)])).rows[0];
    }
    return (await this.pool.query(`SELECT i.id,i.role FROM vexel_live.sessions s JOIN vexel_live.identities i ON i.id=s.identity_id
      WHERE s.access_digest=$1 AND s.access_expires>clock_timestamp() AND s.refresh_expires>clock_timestamp() AND NOT s.revoked`,
    [digest(access)])).rows[0];
  }

  async logout(access:string,correlation:string) {
    if (!validToken(access)) return;
    await this.transaction(async client=>{
      const {rows:[session]}=await client.query("UPDATE vexel_live.sessions SET revoked=true WHERE access_digest=$1 AND NOT revoked RETURNING identity_id",
        [digest(access)]);
      if (session) await this.audit(client,session.identity_id,"logout",correlation);
    });
  }

  async sessions(actor:LivePrincipal,access:string) {
    const {rows}=await this.pool.query(`SELECT id,access_expires AS "accessExpires",refresh_expires AS "refreshExpires",
      access_digest=$2 AS current FROM vexel_live.sessions WHERE identity_id=$1 AND NOT revoked
      AND refresh_expires>clock_timestamp() ORDER BY refresh_expires DESC,id LIMIT 100`,[actor.id,digest(access)]);
    return rows;
  }

  async revokeSession(actor:LivePrincipal,id:string,correlation:string) {
    return this.transaction(async client=>{
      const revoked=await client.query("UPDATE vexel_live.sessions SET revoked=true WHERE id=$1 AND identity_id=$2 AND NOT revoked",[id,actor.id]);
      if (revoked.rowCount) await this.audit(client,actor.id,"session_revoked",correlation);
      return Boolean(revoked.rowCount);
    });
  }

  accessEvent(principal:LivePrincipal,event:string,correlation:string) {
    return this.audit(this.pool,principal.id,event,correlation);
  }
}

import { ConflictException, ForbiddenException, Injectable, SetMetadata, UnauthorizedException, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Secret, TOTP } from "otpauth";
import { audit, Database, lockSession } from "./database";
import type { ApiContext, ApiRequest } from "./context";
import type { LoginDto, PasswordDto, ProfileDto, RegisterDto, Role } from "./dto";

const derive = promisify(scrypt);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const tokenLifetimeMs = 15 * 60_000;

export async function hashPassword(password: string, salt = randomBytes(16).toString("hex")) {
  const key = await derive(password, salt, 64) as Buffer;
  return `${salt}:${key.toString("hex")}`;
}

async function passwordMatches(password: string, stored?: string) {
  const salt = stored?.split(":")[0] ?? "00000000000000000000000000000000";
  const candidate = await hashPassword(password, salt);
  return stored !== undefined && timingSafeEqual(Buffer.from(candidate), Buffer.from(stored));
}

export function staffTotp(secret: string) {
  return new TOTP({ issuer: "Vexel Markets Demo", algorithm: "SHA1", digits: 6, period: 30, secret: Secret.fromBase32(secret) });
}

@Injectable()
export class AuthService {
  constructor(private readonly db: Database) {}

  async register(input: RegisterDto, correlation: string) {
    const invite = process.env.DEMO_INVITATION_CODE;
    if (!invite || invite.length < 32 || !timingSafeEqual(Buffer.from(digest(invite)), Buffer.from(digest(input.invitation)))) {
      throw new ForbiddenException("A valid demo invitation is required");
    }
    const id = randomUUID();
    const customerId = randomUUID();
    const email = input.email.toLowerCase();
    const hash = await hashPassword(input.password);
    return this.db.transaction(async client => {
      const inserted = await client.query(
        "INSERT INTO vexel.users (id,email,display_name,password_hash,role) VALUES ($1,$2,$3,$4,'customer') ON CONFLICT (email) DO NOTHING",
        [id, email, input.displayName, hash],
      );
      if (!inserted.rowCount) throw new ConflictException("Demo identity already exists");
      await client.query("INSERT INTO vexel.customers (id,user_id) VALUES ($1,$2)", [customerId, id]);
      await audit(client, id, "user.register", "customer", customerId, correlation);
      return { id, customerId, displayName: input.displayName, mode: "demo" };
    });
  }

  async login(input: LoginDto, correlation: string) {
    const email = input.email.toLowerCase();
    const lookup = await this.db.pool.query<{ id: string; password_hash: string }>("SELECT id,password_hash FROM vexel.users WHERE email=$1", [email]);
    const candidate = lookup.rows[0];
    if (!await passwordMatches(input.password, candidate?.password_hash) || !candidate) {
      throw new UnauthorizedException("Invalid credentials");
    }
    const token = randomBytes(32).toString("base64url");
    return this.db.transaction(async client => {
      const { rows: [user] } = await client.query<{ id: string; role: Role; status: string; totp_secret: string | null; mfa_last_step: string | null; password_hash: string }>(
        "SELECT id,role,status,totp_secret,mfa_last_step,password_hash FROM vexel.users WHERE id=$1 FOR UPDATE", [candidate.id],
      );
      if (!user || user.status !== "active" || user.password_hash !== candidate.password_hash) {
        throw new UnauthorizedException("Invalid credentials");
      }
      if (user.role !== "customer") {
        const now = Date.now();
        const delta = user.totp_secret && input.otp ? staffTotp(user.totp_secret).validate({ token: input.otp, timestamp: now, window: 1 }) : null;
        const step = delta === null ? null : Math.floor(now / 30_000) + delta;
        if (step === null || (user.mfa_last_step !== null && BigInt(user.mfa_last_step) >= BigInt(step))) {
          throw new UnauthorizedException("Invalid credentials");
        }
        await client.query("UPDATE vexel.users SET mfa_last_step=$2 WHERE id=$1", [user.id, step]);
      }
      const expiresAt = new Date(Date.now() + tokenLifetimeMs);
      await client.query("DELETE FROM vexel.sessions WHERE user_id=$1 AND expires_at <= now()", [user.id]);
      await client.query("INSERT INTO vexel.sessions VALUES ($1,$2,$3)", [digest(token), user.id, expiresAt]);
      await audit(client, user.id, "session.login", "user", user.id, correlation);
      return { token, tokenType: "Bearer", expiresAt, role: user.role, mode: "demo" };
    });
  }

  async identity(tokenHash: string) {
    const { rows: [actor] } = await this.db.pool.query<{ id: string; role: Role }>(
      "SELECT u.id,u.role FROM vexel.sessions s JOIN vexel.users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.status='active'",
      [tokenHash],
    );
    return actor;
  }

  async logout({ actor, correlation }: ApiContext) {
    return this.db.transaction(async client => {
      await client.query("DELETE FROM vexel.sessions WHERE token_hash=$1 AND user_id=$2", [actor.tokenHash, actor.id]);
      await audit(client, actor.id, "session.logout", "user", actor.id, correlation);
      return { mode: "demo", revoked: true };
    });
  }

  async profile({ actor }: ApiContext) {
    const { rows: [user] } = await this.db.pool.query(
      "SELECT u.id,u.email,u.display_name AS \"displayName\",u.role,c.id AS \"customerId\",c.status AS \"customerStatus\" FROM vexel.users u LEFT JOIN vexel.customers c ON c.user_id=u.id WHERE u.id=$1",
      [actor.id],
    );
    return { ...user, mode: "demo" };
  }

  async updateProfile({ actor, correlation }: ApiContext, input: ProfileDto) {
    return this.db.transaction(async client => {
      const { rows: [before] } = await client.query("SELECT display_name FROM vexel.users WHERE id=$1 AND status='active' AND role='customer' FOR UPDATE", [actor.id]);
      if (!before) throw new ForbiddenException("Access no longer active");
      await lockSession(client, actor);
      await client.query("UPDATE vexel.users SET display_name=$2 WHERE id=$1", [actor.id, input.displayName]);
      await audit(client, actor.id, "user.profile", "user", actor.id, correlation, { displayNameChanged: before.display_name !== input.displayName });
      return { id: actor.id, displayName: input.displayName, mode: "demo" };
    });
  }

  async changePassword({actor,correlation}:ApiContext,input:PasswordDto) {
    if (input.currentPassword===input.newPassword) throw new ConflictException("Choose a different password");
    const {rows:[candidate]}=await this.db.pool.query("SELECT password_hash FROM vexel.users WHERE id=$1",[actor.id]);
    if (!await passwordMatches(input.currentPassword,candidate?.password_hash)) throw new ForbiddenException("Current password is incorrect");
    const replacement=await hashPassword(input.newPassword);
    return this.db.transaction(async client=>{
      const changed=await client.query(`UPDATE vexel.users SET password_hash=$2
        WHERE id=$1 AND role='customer' AND status='active' AND password_hash=$3`,[actor.id,replacement,candidate.password_hash]);
      if (!changed.rowCount) throw new ForbiddenException("Credentials changed; sign in again");
      await lockSession(client,actor);
      await client.query("DELETE FROM vexel.sessions WHERE user_id=$1",[actor.id]);
      await audit(client,actor.id,"user.password_changed","user",actor.id,correlation,{sessionsRevoked:true});
      return {mode:"demo",sessionsRevoked:true};
    });
  }
}

export const Public = () => SetMetadata("api:public", true);
export const Roles = (...roles: Role[]) => SetMetadata("api:roles", roles);

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private readonly auth: AuthService, private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext) {
    const route = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>("api:public", route)) return true;
    const request = context.switchToHttp().getRequest<ApiRequest>();
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "")?.[1];
    if (!token) throw new UnauthorizedException();
    const tokenHash = digest(token);
    const actor = await this.auth.identity(tokenHash);
    if (!actor) throw new UnauthorizedException();
    const roles = this.reflector.getAllAndOverride<Role[]>("api:roles", route);
    if (!roles?.includes(actor.role)) throw new ForbiddenException();
    request.actor = { ...actor, tokenHash };
    return true;
  }
}

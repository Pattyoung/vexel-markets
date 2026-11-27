import { randomUUID } from "node:crypto";
import { hashPassword, staffTotp } from "./auth";
import { audit, Database } from "./database";
import { staffRoles, type Role } from "./dto";

async function main() {
  if (process.env.TRADING_MODE !== "demo") throw new Error("TRADING_MODE must be demo");
  const { DEMO_STAFF_EMAIL: email, DEMO_STAFF_PASSWORD: password, DEMO_STAFF_TOTP_SECRET: secret, DEMO_STAFF_ROLE: role } = process.env;
  if (!email || !/^[^\s@]+@[^\s@]+\.test$/i.test(email) || email.length > 150 || !password || password.length < 12 || password.length > 128 ||
      !secret || !/^[A-Z2-7]{32,128}$/.test(secret) || !staffRoles.some(value => value === role)) {
    throw new Error("Configure a fictional staff email, password, base32 TOTP secret and valid role");
  }
  staffTotp(secret);
  const id = randomUUID();
  const passwordHash = await hashPassword(password);
  const db = new Database();
  try {
    await db.transaction(async client => {
      const result = await client.query(
        "INSERT INTO vexel.users (id,email,display_name,password_hash,role,totp_secret) VALUES ($1,$2,'Demo staff',$3,$4,$5) ON CONFLICT(email) DO NOTHING",
        [id, email.toLowerCase(), passwordHash, role as Role, secret],
      );
      if (!result.rowCount) throw new Error("Demo identity already exists");
      await audit(client, id, "staff.bootstrap", "user", id, randomUUID(), { role });
    });
    console.log("Demo staff identity created");
  } finally {
    await db.onApplicationShutdown();
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : "Staff bootstrap failed");
  process.exitCode = 1;
});

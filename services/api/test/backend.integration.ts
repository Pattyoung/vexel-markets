import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { demoProxy } from "../../../packages/ui/demo-proxy";
import { createApp } from "../src/app";
import { hashPassword, staffTotp } from "../src/auth";
import { Database } from "../src/database";
import { migrate } from "../src/migration-runner";

jest.setTimeout(30_000);
let app: INestApplication;
let db: Database;
let base: string;
const password = "isolated-demo-fixture";
const invitation = process.env.DEMO_INVITATION_CODE;
if (!invitation) throw new Error("Run this suite through test:integration");

beforeAll(async () => {
  app = await createApp();
  db = app.get(Database);
  await migrate(db.pool);
  await migrate(db.pool);
  await app.listen(0, "127.0.0.1");
  base = `${await app.getUrl()}/v1`;
  process.env.DEMO_API_URL = base;
});
afterAll(async () => { await app?.close(); });

async function request(pathname: string, options: { method?: string; token?: string; body?: object; key?: string } = {}) {
  const response = await fetch(base + pathname, {
    method: options.method ?? "GET",
    headers: {
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.key ? { "Idempotency-Key": options.key } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

async function customer() {
  const email = `${randomUUID()}@example.test`;
  function post(path: string, body: object) {
    return demoProxy(new Request("http://localhost:3100/api/demo/" + path, {
      method: "POST", headers: { Origin: "http://localhost:3100" }, body: JSON.stringify(body),
    }), path.split("/"), "public");
  }
  const created = await post("onboarding/registrations", { email, password, displayName: "Synthetic Tester", invitation });
  expect(created.status).toBe(201);
  const rejectedOrigin = await demoProxy(new Request("http://localhost:3100/api/demo/auth/login", {
    method: "POST", headers: { Origin: "http://localhost:3101" }, body: "{}",
  }), ["auth","login"], "public");
  expect(rejectedOrigin.status).toBe(403);
  expect((await post("auth/login", { email, password: "x".repeat(4100) })).status).toBe(413);
  const session = await post("auth/login", { email, password });
  expect(session.status).toBe(200);
  expect(await session.json()).toEqual({ role: "customer", mode: "demo" });
  const cookie = session.headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly");
  const sessionHeader = cookie.split(";")[0];
  const portal = await demoProxy(new Request("http://localhost:3101/api/demo/accounts", { headers: { Cookie: sessionHeader } }), ["accounts"], "customer");
  expect(portal.status).toBe(200);
  expect((await demoProxy(new Request("http://localhost:3103/api/demo/admin/users", { headers: { Cookie: sessionHeader } }), ["admin","users"], "staff")).status).toBe(401);
  return { ...await created.json(), token: sessionHeader.split("=")[1] };
}

async function staff(role: string) {
  const email = `${randomUUID()}@example.test`;
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const id = randomUUID();
  await db.pool.query("INSERT INTO vexel.users (id,email,display_name,password_hash,role,totp_secret) VALUES ($1,$2,'Test staff',$3,$4,$5)", [id, email, await hashPassword(password), role, secret]);
  const otp = staffTotp(secret).generate();
  if (role === "finance") {
    expect((await request("/auth/login", { method: "POST", body: { email, password } })).status).toBe(401);
  }
  const session = await request("/auth/login", { method: "POST", body: { email, password, otp } });
  expect(session.status).toBe(200);
  if (role === "finance") {
    expect((await request("/auth/login", { method: "POST", body: { email, password, otp } })).status).toBe(401);
  }
  return session.body.token as string;
}

async function account(token: string) {
  const response = await request("/accounts", { method: "POST", token, body: { currency: "USD" } });
  expect(response.status).toBe(201);
  return response.body.id as string;
}

const cash = (token: string, id: string, kind: "deposits" | "withdrawals", amount: string, key = randomUUID()) =>
  request(`/accounts/${id}/${kind}`, { method: "POST", token, key, body: { currency: "USD", amount } });

test("posts the virtual lifecycle once, protects account scope and survives concurrent withdrawals", async () => {
  const owner = await customer();
  const other = await customer();
  const funds = await staff("finance");
  const primary = await account(owner.token);
  const secondary = await account(owner.token);
  const unrelated = await account(other.token);
  const key = randomUUID();

  expect((await request("/accounts")).status).toBe(401);
  expect((await request(`/accounts/${primary}`, { token: other.token })).status).toBe(404);
  expect((await request("/admin/customers", { token: owner.token })).status).toBe(403);
  expect((await request("/admin/customers", { token: funds })).status).toBe(403);
  expect((await cash(owner.token, primary, "deposits", "0.001")).status).toBe(400);
  expect((await cash(owner.token, primary, "deposits", "0")).status).toBe(400);
  const [a, b] = await Promise.all([cash(owner.token, primary, "deposits", "100.50", key), cash(owner.token, primary, "deposits", "100.5", key)]);
  expect([a.status, b.status]).toEqual([201, 201]);
  expect(a.body).toEqual(b.body);
  expect(a.body).toMatchObject({ mode: "demo", funds: "virtual", status: "posted", amount: "100.50" });
  expect((await cash(owner.token, primary, "deposits", "100.51", key)).status).toBe(409);
  expect((await request(`/transactions/requests/${key}`, { token: owner.token })).body).toEqual(a.body);
  expect((await request(`/transactions/requests/${key}`, { token: other.token })).status).toBe(404);

  const transfer = (destinationId: string) => request("/transfers", {
    method: "POST", token: owner.token, key: randomUUID(),
    body: { sourceId: primary, destinationId, amount: "25.15", currency: "USD" },
  });
  expect((await transfer(unrelated)).status).toBe(404);
  const moved = await transfer(secondary);
  expect(moved.status).toBe(201);
  expect((await request(`/accounts/${secondary}`, { token: owner.token })).body.balance).toBe("25.15");
  expect(await cash(owner.token, primary, "withdrawals", "1")).toMatchObject({status:409,
    body:{message:"Staff-reviewed identity verification is required for withdrawals"}});
  process.env.VEXEL_LOCAL_DOCUMENT_SCANNER="fixture";
  process.env.VEXEL_LOCAL_DOCUMENT_RETENTION_DAYS="7";
  const document=await request("/identity/verification",{method:"POST",token:owner.token,body:{
    contentType:"application/pdf",document:Buffer.from("%PDF-1.4\nfictional verification").toString("base64"),
  }});
  expect(document.status).toBe(201);
  expect((await request("/admin/identity/"+document.body.id+"/review",{method:"POST",token:await staff("operations"),
    body:{decision:"approved",feedback:"Synthetic customer verified"}})).status).toBe(201);
  const results = await Promise.all([cash(owner.token, primary, "withdrawals", "50.35"), cash(owner.token, primary, "withdrawals", "50.35")]);
  expect(results.map(entry => entry.status).sort()).toEqual([201, 409]);
  expect((await request(`/accounts/${primary}`, { token: owner.token })).body.balance).toBe("25.00");
  expect((await request(`/accounts/${primary}/transactions`, { token: owner.token })).body.operations).toHaveLength(3);

  const journals = await request(`/admin/operations/${a.body.id}/journals`, { token: funds });
  expect(journals.body.entries.map((line: { book: string }) => line.book)).toEqual(["broker", "broker", "customer", "customer"]);
  expect((await request(`/admin/operations/${moved.body.id}/journals`, { token: funds })).body.entries).toHaveLength(2);
  expect((await request("/admin/reconciliation", { token: funds })).body).toMatchObject({ reconciled: true, unbalancedJournals: "0", missingJournals: "0" });

  const journal = journals.body.entries[0];
  await expect(db.pool.query("UPDATE vexel.ledger_entries SET amount=1 WHERE journal_id=$1", [journal.id])).rejects.toMatchObject({ code: "23514" });
  await expect(db.pool.query("DELETE FROM vexel.audit_events WHERE target_id=$1", [a.body.id])).rejects.toMatchObject({ code: "23514" });
  await expect(db.pool.query(
    `INSERT INTO vexel.ledger_entries (journal_id,line_no,ledger_account_id,book,currency,side,amount)
     SELECT $1,3,ledger_account_id,book,currency,side,amount FROM vexel.ledger_entries WHERE journal_id=$1 LIMIT 1`, [journal.id],
  )).rejects.toMatchObject({ code: "23514" });

  const invalidId = randomUUID();
  await expect(db.transaction(async client => {
    await client.query(
      `INSERT INTO vexel.operations (id,kind,actor_id,destination_id,currency,amount,request_key,fingerprint,correlation_id)
       VALUES ($1,'deposit',$2,$3,'USD',1,$4,'test',$1)`, [invalidId, owner.id, primary, randomUUID()],
    );
    await client.query("INSERT INTO vexel.journals (id,operation_id,book,currency) VALUES ($1,$2,'customer','USD')", [randomUUID(), invalidId]);
  })).rejects.toMatchObject({ code: "23514" });
  expect((await db.pool.query("SELECT id FROM vexel.operations WHERE id=$1", [invalidId])).rowCount).toBe(0);

  // Validate database guard behavior without relying on the API validation layer.
  const atomic = (operationId: string, source: string | null, dest: string | null, kind: string, amount: string, withAudit: boolean) =>
    db.transaction(async client => {
      await client.query(`INSERT INTO vexel.operations (id,kind,actor_id,source_id,destination_id,currency,amount,request_key,fingerprint,correlation_id)
        VALUES ($1,$2,$3,$4,$5,'USD',$6,$7,'audit-fixture',$1)`, [operationId, kind, owner.id, source, dest, amount, randomUUID()]);
      const accounts = await client.query(`SELECT id,code,trading_account_id FROM vexel.ledger_accounts
        WHERE trading_account_id=$1 OR trading_account_id=$2 OR code='virtual_control' OR book='broker'`, [source, dest]);
      const idOf = (code: string, position?: string | null) => accounts.rows.find(row => row.code === code && (!position || row.trading_account_id === position)).id;
      const journals = [
        ["customer", source ? idOf("virtual_liability",source) : idOf("virtual_control"),dest ? idOf("virtual_liability",dest) : idOf("virtual_control")],
        ["broker",idOf(kind === "deposit" ? "virtual_settlement" : "virtual_offset"),idOf(kind === "deposit" ? "virtual_offset" : "virtual_settlement")],
      ];
      for (const [book,debit,credit] of journals) {
        const journal = randomUUID();
        await client.query("INSERT INTO vexel.journals (id,operation_id,book,currency) VALUES ($1,$2,$3,'USD')", [journal,operationId,book]);
        await client.query(`INSERT INTO vexel.ledger_entries (journal_id,line_no,ledger_account_id,book,currency,side,amount)
          VALUES ($1,1,$2,$4,'USD','debit',$5),($1,2,$3,$4,'USD','credit',$5)`, [journal,debit,credit,book,amount]);
      }
      if (withAudit) await client.query(`INSERT INTO vexel.audit_events (actor_id,action,target_type,target_id,correlation_id)
        VALUES ($1,$2,'operation',$3,$3)`, [owner.id,`financial.${kind}`,operationId]);
    });
  const guardIds = [randomUUID(),randomUUID(),randomUUID()];
  await expect(atomic(guardIds[0], null, primary, "deposit", "1", false)).rejects.toThrow("matching audit evidence");
  await expect(atomic(guardIds[1], primary, null, "withdrawal", "26", true)).rejects.toThrow("overdraw");
  await expect(atomic(guardIds[2], null, unrelated, "deposit", "1", true)).rejects.toThrow("belong to the actor");
  expect((await db.pool.query("SELECT id FROM vexel.operations WHERE id=ANY($1::uuid[])", [guardIds])).rowCount).toBe(0);
  const reads = await Promise.all(Array.from({ length: 16 }, () => request(`/accounts/${primary}`, { token: owner.token })));
  expect(reads.every(read => read.status === 200 && read.body.balance === "25.00")).toBe(true);

  const auditor = await staff("auditor");
  const audit = await request("/admin/audit-events", { token: auditor });
  expect(audit.body.events.filter((event: { targetId: string }) => event.targetId === a.body.id)).toEqual([
    expect.objectContaining({ action: "financial.deposit", correlationId: a.body.correlationId }),
  ]);

  expect((await request("/auth/logout", { method: "POST", token: owner.token })).status).toBe(200);
  const change=await request("/auth/change-password",{method:"POST",token:other.token,
    body:{currentPassword:password,newPassword:"replacement-demo-fixture"}});
  expect(change.body).toMatchObject({sessionsRevoked:true});
  expect((await request("/me",{token:other.token})).status).toBe(401);
  expect((await request("/me", { token: owner.token })).status).toBe(401);
});

test("limits listing and administrative mutations to their assigned staff roles", async () => {
  const operator = await staff("operations");
  const catalog = await staff("catalog");
  const customerInfo = await db.pool.query<{ id: string }>("SELECT id FROM vexel.customers ORDER BY created_at DESC LIMIT 1");
  const c = customerInfo.rows[0];
  expect((await request("/admin/customers", { token: operator })).status).toBe(200);
  const label="paging-"+randomUUID();
  await db.pool.query(`WITH created AS (
    INSERT INTO vexel.users(id,email,display_name,password_hash,role)
    SELECT gen_random_uuid(),gen_random_uuid()::text||'@fixture.test',$1,'unused-pagination-fixture','customer'
    FROM generate_series(1,51) RETURNING id
  ) INSERT INTO vexel.customers(id,user_id) SELECT gen_random_uuid(),id FROM created`,[label]);
  const search="/admin/customers?search="+label;
  const first=await request(search,{token:operator});
  expect(first.body.customers).toHaveLength(50);
  const second=await request(search+"&before="+first.body.nextCursor,{token:operator});
  expect(second.body.customers).toHaveLength(1);
  expect(first.body.customers.some((row:{id:string})=>row.id===second.body.customers[0].id)).toBe(false);
  expect((await request(search,{token:catalog})).status).toBe(403);
  expect((await request(`/admin/customers/${c.id}/status`, { method: "PATCH", token: operator, body: { status: "restricted", reason: "Integration test" } })).status).toBe(200);
  const symbol = `XAU/USD-${randomUUID().slice(0, 5).toUpperCase()}`;
  const instrument = { symbol, name: "Demo Gold", assetClass: "metals", baseCurrency: "XAU", quoteCurrency: "USD" };
  expect((await request("/admin/instruments", { method: "POST", token: operator, body: instrument })).status).toBe(403);
  const created = await request("/admin/instruments", { method: "POST", token: catalog, body: instrument });
  expect(created.body).toMatchObject({ listed: false, tradingEnabled: false });
  const listed = await request(`/admin/instruments/${created.body.id}/listing`, {
    method: "PATCH", token: catalog, body: { status: "listed", reason: "Catalog integration test" },
  });
  expect(listed.body).toMatchObject({ listed: true, tradingEnabled: false });
});

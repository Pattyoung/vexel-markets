type Mode = "public" | "customer" | "staff";

function allowed(mode: Mode, method: string, path: string) {
  if (method === "POST" && path === "auth/login") return true;
  if (method === "POST" && path === "auth/logout") return mode !== "public";
  if (mode === "public") return method === "POST" && path === "onboarding/registrations";
  if (mode === "customer" && path==="me" && method==="PATCH") return true;
  if (mode === "customer" && path==="auth/change-password") return method==="POST";
  if (mode === "customer" && path==="identity/verification") return method==="GET" || method==="POST";
  if (mode === "staff" && /^admin\/identity(?:\/[^/]+\/document)?$/.test(path)) return method==="GET";
  if (mode === "staff" && /^admin\/identity\/[\da-f-]+\/(review|delete-expired)$/.test(path)) return method==="POST";
  if (mode === "staff" && /^admin\/(users|customers|accounts)\/[\da-f-]+\/status$/.test(path)) return method==="PATCH";
  if (mode === "staff" && path==="admin/trade-automation") return method==="GET";
  if (mode === "customer" && /^accounts\/[\da-f-]+\/automation(?:\/|$)/.test(path)) {
    const tail=path.split("/").slice(3).join("/");
    return method==="POST" ? !tail || /^[\da-f-]+\/(amend|cancel)$/.test(tail) : method==="GET" && !tail;
  }
  if (mode === "customer" && /^accounts\/[\da-f-]+\/crypto\//.test(path)) {
    const action=path.split("/").slice(3).join("/");
    return method === "GET" ? /^(assets|deposits|withdrawals)$/.test(action)
      : method === "POST" && /^(address|detect|withdrawals|deposits\/[\da-f-]+\/credit|withdrawals\/[\da-f-]+\/settle)$/.test(action);
  }
  if (mode === "staff" && path.startsWith("admin/crypto/")) {
    return method === "GET" ? /^admin\/crypto\/(deposits|withdrawals|inventory)$/.test(path)
      : method === "POST" && /^admin\/crypto\/withdrawals\/[\da-f-]+\/(review|decision|process)$/.test(path);
  }
  if (mode === "customer") return method === "GET"
    ? /^(me|account-options|accounts|market\/snapshot|accounts\/[\da-f-]+(?:\/(?:risk|valuation|requotes|transactions|orders|positions|order-requests\/[\w-]+))?)$/.test(path)
    : /^(accounts|accounts\/[\da-f-]+\/(?:deposits|withdrawals|orders|requotes\/[\da-f-]+\/(?:accept|reject))|transfers)$/.test(path);
  return method === "GET"
    ? /^admin\/(?:users|customers|accounts|instruments|orders|market|risk|trading-authority\/instruments\/[\da-f-]+|audit-events|reconciliation|operations|operations\/[\da-f-]+\/journals|dealing\/(?:exposure|instruments\/[\da-f-]+\/(?:positions|history)))$/.test(path)
    : /^admin\/(?:trading-authority\/(?:instruments\/[\da-f-]+|versions\/[\da-f-]+\/(?:review|activate|retire))|market\/(?:instruments\/[\da-f-]+\/policies|policies\/[\da-f-]+\/approval))$/.test(path);
}

async function readBody(request: Request, bodyLimit: number): Promise<Uint8Array | null> {
  const stream = request.body;
  if (!stream) return new Uint8Array();
  if (Number(request.headers.get("content-length")) > bodyLimit) return null;
  const reader = stream.getReader();
  const body = new Uint8Array(bodyLimit);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body.slice(0, size);
      if (size + value.byteLength > bodyLimit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      body.set(value, size);
      size += value.byteLength;
    }
  } finally { reader.releaseLock(); }
}

export async function demoProxy(request: Request, parts: string[], mode: Mode) {
  const path = parts.join("/");
  const url = new URL(request.url);
  const respond = (data: unknown, status: number, cookie?: string) => Response.json(data, {
    status, headers: { "Cache-Control": "no-store", ...(cookie ? { "Set-Cookie": cookie } : {}) },
  });
  if (parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part)) || !allowed(mode, request.method, path)) return respond({ message: "Not found" }, 404);
  const writes = request.method === "POST" || request.method === "PATCH";
  if (writes && request.headers.get("origin") !== url.origin) return respond({ message: "Origin mismatch" }, 403);

  const name = mode === "staff" ? "vexel_staff_demo" : "vexel_customer_demo";
  const token = request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(name + "="))?.slice(name.length + 1);
  const session = (value: string, age: number) => `${name}=${value}; Path=/api/demo; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === "https:" ? "; Secure" : ""}`;
  const publicRoute = path === "auth/login" || path === "onboarding/registrations";
  if (!publicRoute && (!token || !/^[A-Za-z0-9_-]{43}$/.test(token))) return respond({ message: "Sign in to the demo" }, 401);

  try {
    const root = process.env.DEMO_API_URL ?? "http://127.0.0.1:3200/v1";
    const key = request.headers.get("idempotency-key");
    const body = writes ? await readBody(request, path==="identity/verification" ? 350000 : 4096) : undefined;
    if (body === null) return respond({ message: "Request too large" }, 413);
    const upstream = await fetch(`${root}/${path}${url.search}`, {
      method: request.method, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(7000),
      headers: { ...(body?.byteLength ? { "Content-Type": "application/json" } : {}), ...(!publicRoute ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { "Idempotency-Key": key } : {}) },
      body: body ? new TextDecoder().decode(body) : undefined,
    });
    const payload = await upstream.json();
    if (path === "auth/login" && upstream.ok) {
      if ((mode === "staff") === (payload.role === "customer") || typeof payload.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(payload.token)) {
        return respond({ message: "Use the sign-in for your account type" }, 403);
      }
      return respond({ role: payload.role, mode: "demo" }, 200, session(payload.token, 900));
    }
    return respond(payload, upstream.status, path === "auth/logout" ||
      (path==="auth/change-password" && upstream.ok) ? session("", 0) : undefined);
  } catch {
    return respond({ message: "Demo API unavailable. For a pending request, retry with the same reference." }, 503);
  }
}

type Mode = "public" | "customer" | "staff";

function allowed(mode: Mode, method: string, path: string) {
  if (method === "POST" && path === "auth/login") return true;
  if (method === "POST" && path === "auth/logout") return mode !== "public";
  if (mode === "public") return method === "POST" && path === "onboarding/registrations";
  if (mode === "customer") return method === "GET"
    ? /^(me|accounts|market\/snapshot|accounts\/[\da-f-]+(?:\/(?:risk|transactions|orders|order-requests\/[\w-]+))?)$/.test(path)
    : /^(accounts|accounts\/[\da-f-]+\/(?:deposits|withdrawals|orders)|transfers)$/.test(path);
  return method === "GET"
    ? /^admin\/(?:users|customers|accounts|instruments|orders|market|risk|audit-events|reconciliation|operations|operations\/[\da-f-]+\/journals|dealing\/(?:exposure|instruments\/[\da-f-]+\/(?:positions|history)))$/.test(path)
    : /^admin\/market\/(?:instruments\/[\da-f-]+\/policies|policies\/[\da-f-]+\/approval)$/.test(path);
}

export async function demoProxy(request: Request, parts: string[], mode: Mode) {
  const path = parts.join("/");
  const url = new URL(request.url);
  const respond = (data: unknown, status: number, cookie?: string) => Response.json(data, {
    status, headers: { "Cache-Control": "no-store", ...(cookie ? { "Set-Cookie": cookie } : {}) },
  });
  if (parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part)) || !allowed(mode, request.method, path)) return respond({ message: "Not found" }, 404);
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) return respond({ message: "Origin mismatch" }, 403);

  const name = mode === "staff" ? "vexel_staff_demo" : "vexel_customer_demo";
  const token = request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(name + "="))?.slice(name.length + 1);
  const session = (value: string, age: number) => `${name}=${value}; Path=/api/demo; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === "https:" ? "; Secure" : ""}`;
  const publicRoute = path === "auth/login" || path === "onboarding/registrations";
  if (!publicRoute && (!token || !/^[A-Za-z0-9_-]{43}$/.test(token))) return respond({ message: "Sign in to the demo" }, 401);

  try {
    const root = process.env.DEMO_API_URL ?? "http://127.0.0.1:3200/v1";
    const key = request.headers.get("idempotency-key");
    const body = request.method === "POST" ? await request.text() : undefined;
    if (body && Buffer.byteLength(body) > 4096) return respond({ message: "Request too large" }, 413);
    const upstream = await fetch(`${root}/${path}${url.search}`, {
      method: request.method, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(7000),
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(!publicRoute ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { "Idempotency-Key": key } : {}) },
      body,
    });
    const payload = await upstream.json();
    if (path === "auth/login" && upstream.ok) {
      if ((mode === "staff") === (payload.role === "customer") || typeof payload.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(payload.token)) {
        return respond({ message: "Use the sign-in for your account type" }, 403);
      }
      return respond({ role: payload.role, mode: "demo" }, 200, session(payload.token, 900));
    }
    return respond(payload, upstream.status, path === "auth/logout" ? session("", 0) : undefined);
  } catch {
    return respond({ message: "Demo API unavailable. For a pending request, retry with the same reference." }, 503);
  }
}

import { demoProxy } from "@vexel/ui/demo-proxy";

async function handle(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return demoProxy(request, (await context.params).path, "customer");
}

export { handle as GET, handle as POST, handle as PATCH };

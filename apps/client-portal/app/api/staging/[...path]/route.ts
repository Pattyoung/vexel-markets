import { stagingBridge } from "@vexel/ui/staging-bridge";

async function handle(request:Request,context:{params:Promise<{path:string[]}>}) {
  return stagingBridge(request,(await context.params).path);
}

export { handle as GET, handle as POST };

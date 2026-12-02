import { Frame } from "@vexel/ui";
import { stagingBridgeEnabled } from "@vexel/ui/staging-bridge";
import { LiveTerminal } from "./terminal";

export default async function Page({searchParams}:{searchParams:Promise<{account?:string|string[]}>}){
  const {account}=await searchParams;
  const sharedStaging=stagingBridgeEnabled();
  return <Frame label="Live account terminal" badge="Isolated account gateway" dark><LiveTerminal
    sharedStaging={sharedStaging} initialAccount={sharedStaging && typeof account==="string" && /^[\da-f-]{36}$/i.test(account) ? account : ""} /></Frame>;
}

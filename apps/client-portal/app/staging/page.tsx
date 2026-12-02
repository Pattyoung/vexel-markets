import { Frame } from "@vexel/ui";
import { stagingBridgeEnabled } from "@vexel/ui/staging-bridge";
import { StagingPortal } from "./staging-portal";

export default async function Page({searchParams}:{searchParams:Promise<{account?:string}>}) {
  const {account}=await searchParams;
  return <Frame label="Staging customer portal" current="/staging" groups={[]}>
    <a href="/">Return to demo portal</a>
    <h1>Staging accounts</h1>
    <p className="lead">Isolated staging · test funds and test execution</p>
    {stagingBridgeEnabled() ? <StagingPortal preferredAccount={account}/> :
      <p>Local staging access is unavailable in this deployment.</p>}
  </Frame>;
}

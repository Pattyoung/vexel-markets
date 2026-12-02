import { Button, Frame, type Screen } from "@vexel/ui";
import { CustomerWorkspace } from "@vexel/ui/demo-workspace";
import { stagingBridgeEnabled } from "@vexel/ui/staging-bridge";
import { groups } from "../lib/screens";

const terminal = process.env.NEXT_PUBLIC_TERMINAL_URL ?? "http://localhost:3102";
const stagingTerminal = process.env.NEXT_PUBLIC_STAGING_TERMINAL_URL
  ?? (process.env.NODE_ENV === "development" ? "http://localhost:3102/live" : undefined);

export function ScreenPage({ screen, current }: { screen: Screen; current: string }) {
  return <Frame label="Client portal" groups={groups} current={current}>
    <h1>{screen.title}</h1><p className="lead">Local demo · Virtual funds only</p>
    {["/", "/account-overview"].includes(current) && stagingTerminal && <section aria-labelledby="staging-trading" className="section-gap rounded-xl border border-sky-500/30 bg-sky-500/5 p-5">
      <p className="fine">ISOLATED TEST ENVIRONMENT</p>
      <h2 id="staging-trading" className="text-lg font-semibold">Staging trading</h2>
      <p className="mb-4">Place test orders with staging credentials and test funds. Your demo portal account stays separate. Real-money trading is disabled.</p>
      {stagingBridgeEnabled() && <Button asChild><a href="/staging">View staging accounts</a></Button>}
      <Button asChild variant="outline"><a href={stagingTerminal} target="_blank" rel="noopener">Open staging terminal (new tab)</a></Button>
    </section>}
    {current === "/" && <div className="flow section-gap"><Button asChild variant="outline"><a href={terminal}>Open demo terminal</a></Button><Button asChild variant="outline"><a href="/account-overview">View demo account</a></Button></div>}
    <div className="section-gap"><CustomerWorkspace page={current} /></div>
  </Frame>;
}

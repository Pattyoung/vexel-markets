import { Button, Frame, type Screen } from "@vexel/ui";
import { CustomerWorkspace } from "@vexel/ui/demo-workspace";
import { groups } from "../lib/screens";

const terminal = process.env.NEXT_PUBLIC_TERMINAL_URL ?? "http://localhost:3102";

export function ScreenPage({ screen, current }: { screen: Screen; current: string }) {
  return <Frame label="Client portal" groups={groups} current={current}>
    <h1>{screen.title}</h1><p className="lead">Local demo · Virtual funds only</p>
    {current === "/" && <div className="flow section-gap"><Button asChild><a href={terminal}>Open trading terminal</a></Button><Button asChild variant="outline"><a href="/account-overview">View account</a></Button></div>}
    <div className="section-gap"><CustomerWorkspace page={current} /></div>
  </Frame>;
}

import { Button, Frame, Panel, type Screen } from "@vexel/ui";
import { PreviewForm } from "@vexel/ui/preview-form";
import { ScreenContent } from "@vexel/ui/screen-content";
import { groups } from "../lib/screens";

const terminal = process.env.NEXT_PUBLIC_TERMINAL_URL ?? "http://localhost:3102";

export function ScreenPage({ screen, current }: { screen: Screen; current: string }) {
  return <Frame label="Client portal" groups={groups} current={current}>
    <h1>{screen.title}</h1><p className="lead">{screen.description}</p>
    {current === "/" && <div className="flow section-gap"><Button asChild><a href={terminal}>Open trading terminal</a></Button><Button asChild variant="outline"><a href="/account-overview">View account</a></Button></div>}
    <ScreenContent screen={screen} />
    {screen.fields && <section className="section-gap"><PreviewForm fields={screen.fields} /></section>}
    {current === "/security" && <div className="section-gap"><Panel title="Account controls"><p className="fine">Authentication, session revocation and MFA enrollment require the identity service.</p></Panel></div>}
  </Frame>;
}

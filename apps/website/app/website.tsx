import { DemoSignIn } from "@vexel/ui/demo-workspace";
import { Brand, Button, DataTable, Panel, type Screen } from "@vexel/ui";
import { PreviewForm } from "@vexel/ui/preview-form";
import { ScreenContent } from "@vexel/ui/screen-content";
import { groups } from "../lib/screens";

const portal = process.env.NEXT_PUBLIC_PORTAL_URL ?? "http://localhost:3101";
const terminal = process.env.NEXT_PUBLIC_TERMINAL_URL ?? "http://localhost:3102";

export function Website({ screen, current }: { screen: Screen; current: string }) {
  const auth = current === "/login" || current === "/registration";
  return <div className="public-site">
    <a className="skip-link" href="#main">Skip to content</a>
    <div className="public-status">Vexel Markets demo · Virtual funds and simulated data</div>
    <header className="public-header">
      <Brand />
      <nav className="public-menu" aria-label="Website">{groups.map(group => <details key={group.label}><summary>{group.label}</summary><div>{group.items.map(item => <a key={item.href} href={item.href} aria-current={item.href === current ? "page" : undefined}>{item.title}</a>)}</div></details>)}</nav>
      <div className="flow"><Button asChild variant="outline"><a href="/login">Sign in</a></Button><Button asChild><a href="/registration">Explore demo</a></Button></div>
    </header>
    <main id="main" className="public-main">
      {current === "/" ? <>
        <section className="public-hero">
          <div><span className="badge">Forex demo</span><h1>{screen.title}</h1><p className="lead">{screen.description}</p>
            <div className="flow section-gap"><Button asChild><a href={terminal}>Explore terminal</a></Button><Button asChild variant="outline"><a href="/account-types">View account types</a></Button></div>
          </div><MarketPreview />
        </section>
        <section className="section-gap"><h2>Explore currency pairs</h2><div className="section-gap"><ScreenContent screen={screen} /></div></section>
      </> : auth ? <section className="auth-layout">
        <div className="auth-form"><span className="badge">Demo access</span><h1>{screen.title}</h1><p className="lead">Use a fictional identity in this local demo.</p>
          <DemoSignIn register={current === "/registration"} />
          <div className="flow"><Button asChild variant="outline"><a href={current === "/login" ? "/registration" : "/login"}>{current === "/login" ? "Explore registration" : "Back to sign in"}</a></Button>{current === "/login" && <Button asChild variant="ghost"><a href={portal}>Open demo portal</a></Button>}</div>
        </div>
        <div className="auth-visual"><h2>Explore forex with virtual funds</h2><p className="lead">Practice reviewing quotes and orders in the browser terminal.</p><MarketPreview /></div>
      </section> : <>
        <h1>{screen.title}</h1><p className="lead">{screen.description}</p><ScreenContent screen={screen} />
        {screen.fields && <div className="section-gap"><PreviewForm fields={screen.fields} /></div>}
      </>}
    </main>
    <footer className="public-footer"><Brand /><a href="/legal-documents">Legal documents</a><a href="/contact">Contact</a><span>Virtual funds only</span></footer>
  </div>;
}

function MarketPreview() {
  return <Panel className="market-preview" title="Market watch">
    <p className="fine">DEMO · Synthetic quote fixtures</p>
    <DataTable name="Illustrative bid and ask" columns={["Pair", "Bid", "Ask"]} rows={[["EUR/USD", "1.08419", "1.08423"], ["GBP/USD", "1.27104", "1.27110"], ["USD/JPY", "153.427", "153.435"]]} />
  </Panel>;
}

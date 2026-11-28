import { Button, Frame, type Screen } from "@vexel/ui";
import { AdminWorkspace } from "@vexel/ui/demo-workspace";
import { groups } from "../lib/screens";

const trace: Record<string, { href: string; label: string }> = {
  "/": { href: "/orders", label: "Inspect orders" },
  "/orders": { href: "/internal-dealing-book", label: "Inspect dealing entries" },
  "/internal-dealing-book": { href: "/exposure", label: "Review exposure" },
  "/exposure": { href: "/dealing-pandl", label: "Review broker P&L" },
  "/pricing": { href: "/spreads", label: "Review spread policies" },
  "/risk": { href: "/audit-logs", label: "Review audit evidence" },
};

export function ScreenPage({ screen, current }: { screen: Screen; current: string }) {
  const next = Object.hasOwn(trace, current) ? trace[current] : undefined;
  return <Frame label="Admin dashboard" groups={groups} current={current}>
    <h1>{screen.title}</h1><p className="lead">Local demo · Staff access required</p>
    {next && <div className="section-gap"><Button asChild variant="outline"><a href={next.href}>{next.label}</a></Button></div>}
    <div className="section-gap"><AdminWorkspace page={current} /></div>
  </Frame>;
}

import { DataTable, Metrics, Panel, type Screen } from "./primitives";

export function ScreenContent({ screen }: { screen: Screen }) {
  return <>
    {screen.metrics && <div className="section-gap"><Metrics values={screen.metrics} /></div>}
    {screen.columns && <div className="section-gap"><Panel title={screen.metrics ? "Recent activity" : undefined}><DataTable name={screen.title} columns={screen.columns} rows={screen.rows ?? []} /></Panel></div>}
  </>;
}

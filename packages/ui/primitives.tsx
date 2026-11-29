import type { ReactNode } from "react";

export type NavGroup = { label: string; items: { href: string; title: string }[] };
export type Screen = { title: string; description: string; columns?: string[]; rows?: string[][]; metrics?: [string, string][]; fields?: { label: string; kind?: "email" | "amount" | "textarea" }[] };

export function Brand({ href = "/" }: { href?: string }) {
  return <a className="brand" href={href}><span aria-hidden="true">V</span> Vexel Markets</a>;
}

export function Frame({ label, groups, current, children, dark = false, badge="DEMO · Simulated data" }: { label: string; groups?: NavGroup[]; current?: string; children: ReactNode; dark?: boolean; badge?:string }) {
  return <div className={dark ? "terminal-shell" : "app-shell"}>
    <a className="skip-link" href="#main">Skip to content</a>
    <header className="app-header"><Brand /><span className="app-label">{label}</span><span className="badge">{badge}</span></header>
    <div className={groups ? "shell-grid" : ""}>
      {groups && <nav className="sidebar" aria-label={label}>{groups.map(group => <section key={group.label}><h2>{group.label}</h2>{group.items.map(item => <a key={item.href} href={item.href} aria-current={current === item.href ? "page" : undefined}>{item.title}</a>)}</section>)}</nav>}
      <main id="main" className={dark ? "terminal-main" : "workspace"}>{children}</main>
    </div>
  </div>;
}

export function Panel({ title, children, className = "" }: { title?: string; children: ReactNode; className?: string }) {
  return <section className={`panel ${className}`}>{title && <h2>{title}</h2>}{children}</section>;
}

export function State({ title, children, loading = false, error = false }: { title: string; children?: ReactNode; loading?: boolean; error?: boolean }) {
  return <div className="state" role={error ? "alert" : "status"} aria-busy={loading || undefined}><strong>{title}</strong>{children && <div>{children}</div>}</div>;
}

export function Metrics({ values }: { values: [string, string][] }) {
  return <dl className="metrics">{values.map(([label, value]) => <div className="panel metric" key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

export function DataTable({ columns, rows, name, empty = "No records to show" }: { columns: string[]; rows: string[][]; name: string; empty?: string }) {
  if (!rows.length) return <State title={empty} />;
  return <div className="table-scroll" role="region" aria-label={name} tabIndex={0}><table><thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead><tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody></table></div>;
}

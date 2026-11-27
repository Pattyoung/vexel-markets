import type { ReactNode } from "react";
import "./globals.css";

export const metadata = { title: "Trading terminal | Vexel Markets", description: "Vexel Markets demo environment" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body className="terminal-theme">{children}</body></html>;
}

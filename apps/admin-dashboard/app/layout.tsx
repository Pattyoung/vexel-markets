import type { ReactNode } from "react";
import "./globals.css";

export const metadata = { title: "Admin dashboard | Vexel Markets", description: "Vexel Markets demo environment" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}

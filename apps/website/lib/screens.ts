import type { NavGroup, Screen } from "@vexel/ui";
import { publicScreens } from "./screen-data";

export const groups: NavGroup[] = [
  { label: "Markets", items: [
    { title: "Trading instruments", href: "/trading-instruments" },
    { title: "Trading conditions", href: "/trading-conditions" },
    { title: "Spreads and commissions", href: "/spreads-and-commissions" },
  ] },
  { label: "Accounts", items: [
    { title: "Account types", href: "/account-types" },
    { title: "Deposits and withdrawals", href: "/deposits-and-withdrawals" },
  ] },
  { label: "Company", items: [
    { title: "About", href: "/about" },
    { title: "Legal documents", href: "/legal-documents" },
    { title: "Contact", href: "/contact" },
  ] },
];

export const screenKeys = Object.keys(publicScreens);

export function getScreen(key: string): Screen | undefined {
  return Object.hasOwn(publicScreens, key) ? publicScreens[key] : undefined;
}

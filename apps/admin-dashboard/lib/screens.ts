import type { NavGroup, Screen } from "@vexel/ui";
import { fixtureScreens } from "./screen-data";

export const groups: NavGroup[] = [
  {
    "label": "Operations",
    "items": [
      {
        "title": "Overview",
        "href": "/"
      },
      {
        "title": "Customers",
        "href": "/customers"
      },
      {
        "title": "Accounts",
        "href": "/accounts"
      },
      {
        "title": "Verification",
        "href": "/verification"
      },
      {
        "title": "Deposits and withdrawals",
        "href": "/deposits-and-withdrawals"
      }
    ]
  },
  {
    "label": "Trading and dealing",
    "items": [
      {
        "title": "Trading activity",
        "href": "/trading-activity"
      },
      {
        "title": "Orders",
        "href": "/orders"
      },
      {
        "title": "Positions",
        "href": "/positions"
      },
      {
        "title": "Pricing",
        "href": "/pricing"
      },
      {
        "title": "Spreads",
        "href": "/spreads"
      },
      {
        "title": "Market data",
        "href": "/market-data"
      },
      {
        "title": "Internal dealing book",
        "href": "/internal-dealing-book"
      },
      {
        "title": "Exposure",
        "href": "/exposure"
      },
      {
        "title": "Dealing P&L",
        "href": "/dealing-pandl"
      },
      {
        "title": "Risk",
        "href": "/risk"
      }
    ]
  },
  {
    "label": "Governance",
    "items": [
      {
        "title": "Reports",
        "href": "/reports"
      },
      {
        "title": "Audit logs",
        "href": "/audit-logs"
      },
      {
        "title": "Staff permissions",
        "href": "/staff-permissions"
      }
    ]
  }
];

const screens: Record<string, Screen> = fixtureScreens;
export const screenKeys = Object.keys(screens);

export function getScreen(key: string): Screen | undefined {
  return Object.hasOwn(screens, key) ? screens[key] : undefined;
}

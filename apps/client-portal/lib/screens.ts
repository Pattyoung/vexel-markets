import type { NavGroup, Screen } from "@vexel/ui";
import { fixtureScreens } from "./screen-data";

export const groups: NavGroup[] = [
  {
    "label": "Overview",
    "items": [
      {
        "title": "Dashboard",
        "href": "/"
      },
      {
        "title": "Trading accounts",
        "href": "/trading-accounts"
      },
      {
        "title": "Account overview",
        "href": "/account-overview"
      }
    ]
  },
  {
    "label": "Funds",
    "items": [
      {
        "title": "Deposits",
        "href": "/deposits"
      },
      {
        "title": "Withdrawals",
        "href": "/withdrawals"
      },
      {
        "title": "Transfers",
        "href": "/transfers"
      },
      {
        "title": "Transaction history",
        "href": "/transaction-history"
      }
    ]
  },
  {
    "label": "My profile",
    "items": [
      {
        "title": "Verification",
        "href": "/verification"
      },
      {
        "title": "Profile",
        "href": "/profile"
      },
      {
        "title": "Security",
        "href": "/security"
      },
      {
        "title": "Support",
        "href": "/support"
      }
    ]
  }
];

const screens: Record<string, Screen> = fixtureScreens;
export const screenKeys = Object.keys(screens);

export function getScreen(key: string): Screen | undefined {
  return Object.hasOwn(screens, key) ? screens[key] : undefined;
}

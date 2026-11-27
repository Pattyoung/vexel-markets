import type { Screen } from "@vexel/ui";

export const publicScreens: Record<string, Screen> = {
  "": {
    "title": "Practice trading forex",
    "description": "Explore currency pairs, read bid and ask quotes, and review an order with virtual funds.",
    "rows": [
      [
        "EUR/USD",
        "Euro / US dollar",
        "Illustrative fixture"
      ],
      [
        "GBP/USD",
        "British pound / US dollar",
        "Illustrative fixture"
      ],
      [
        "USD/JPY",
        "US dollar / Japanese yen",
        "Illustrative fixture"
      ]
    ],
    "columns": [
      "Instrument",
      "Description",
      "Availability"
    ]
  },
  "about": {
    "title": "About Vexel Markets",
    "description": "An independent forex brokerage in development. Vexel Markets is the counterparty to customer trades and executes orders internally.",
    "rows": [
      [
        "Pricing",
        "External market references inform broker quotes"
      ],
      [
        "Execution",
        "Orders are decided internally"
      ],
      [
        "Demo",
        "Practice uses virtual funds"
      ]
    ],
    "columns": [
      "Area",
      "Operating model"
    ]
  },
  "trading-instruments": {
    "title": "Trading instruments",
    "description": "Browse an illustrative instrument catalog. The executable demo instrument is pending approval.",
    "rows": [
      [
        "EUR/USD",
        "Euro / US dollar",
        "Proposed"
      ],
      [
        "GBP/USD",
        "British pound / US dollar",
        "Illustrative"
      ],
      [
        "USD/JPY",
        "US dollar / Japanese yen",
        "Illustrative"
      ]
    ],
    "columns": [
      "Pair",
      "Currencies",
      "Status"
    ]
  },
  "account-types": {
    "title": "Account types",
    "description": "Explore the demo account and its virtual balance. Live account terms are pending approval.",
    "rows": [
      [
        "Demo account",
        "Virtual funds",
        "Prototype"
      ],
      [
        "Live account",
        "Terms pending approval",
        "Unavailable"
      ]
    ],
    "columns": [
      "Account",
      "Funding",
      "Status"
    ]
  },
  "trading-conditions": {
    "title": "Trading conditions",
    "description": "Review the information that will accompany each instrument and order.",
    "rows": [
      [
        "Execution",
        "Instant internal execution",
        "Design baseline"
      ],
      [
        "Contract sizes and sessions",
        "Pending approval",
        "Unavailable"
      ],
      [
        "Leverage and margin",
        "Pending approval",
        "Unavailable"
      ],
      [
        "Quote change policy",
        "Pending approval",
        "Unavailable"
      ]
    ],
    "columns": [
      "Condition",
      "Treatment",
      "Status"
    ]
  },
  "spreads-and-commissions": {
    "title": "Spreads and commissions",
    "description": "The broker manages quoted spreads. Approved fees and financing terms will appear here when available.",
    "rows": [
      [
        "Spread policy",
        "Pending approval"
      ],
      [
        "Commission schedule",
        "Pending approval"
      ],
      [
        "Financing schedule",
        "Pending approval"
      ]
    ],
    "columns": [
      "Pricing item",
      "Status"
    ]
  },
  "deposits-and-withdrawals": {
    "title": "Deposits and withdrawals",
    "description": "The demo uses virtual funds. Real deposits and withdrawals are unavailable.",
    "rows": [
      [
        "Demo credit",
        "Virtual funds only",
        "Preview available"
      ],
      [
        "Bank and payment providers",
        "Pending approval",
        "Unavailable"
      ]
    ],
    "columns": [
      "Method",
      "Treatment",
      "Status"
    ]
  },
  "legal-documents": {
    "title": "Legal documents",
    "description": "Document inventory for review. Published agreements require professional and release approval.",
    "rows": [
      [
        "Customer agreement",
        "Draft pending"
      ],
      [
        "Execution and conflicts disclosure",
        "Draft pending"
      ],
      [
        "Privacy notice",
        "Draft pending"
      ],
      [
        "Risk disclosure",
        "Draft pending"
      ],
      [
        "Complaints procedure",
        "Draft pending"
      ]
    ],
    "columns": [
      "Document",
      "Status"
    ]
  },
  "contact": {
    "title": "Contact",
    "description": "Preview the enquiry form. Messages are kept in this screen only.",
    "fields": [
      {
        "label": "Email",
        "kind": "email"
      },
      {
        "label": "Topic"
      },
      {
        "label": "Message",
        "kind": "textarea"
      }
    ]
  },
  "registration": {
    "title": "Create a demo profile",
    "description": "Preview invited tester onboarding. Use fictional information only.",
    "fields": [
      {
        "label": "Display name"
      },
      {
        "label": "Email",
        "kind": "email"
      },
      {
        "label": "Invitation reference"
      }
    ]
  },
  "login": {
    "title": "Sign in",
    "description": "Preview the demo sign-in handoff with a fictional email address.",
    "fields": [
      {
        "label": "Email",
        "kind": "email"
      }
    ]
  }
};

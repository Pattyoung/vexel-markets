import type { Screen } from "@vexel/ui";

export const fixtureScreens: Record<string, Screen> = {
  "": {
    "title": "Your demo workspace",
    "description": "Demo account • Trading and cash activity at a glance.",
    "rows": [
      [
        "TX-0081",
        "Virtual funding",
        "DM-1042",
        "+10,000.00 USD",
        "Posted"
      ],
      [
        "TX-0074",
        "Virtual funding request",
        "DM-1088",
        "2,000.00 USD",
        "Under review"
      ]
    ],
    "columns": [
      "Reference",
      "Type",
      "Account",
      "Amount",
      "Fixture status"
    ],
    "metrics": [
      [
        "Virtual balance",
        "USD 10,000.00"
      ],
      [
        "Equity fixture",
        "USD 10,024.00"
      ],
      [
        "Verification",
        "In review"
      ]
    ]
  },
  "trading-accounts": {
    "title": "Trading accounts",
    "description": "Review your account currency, permissions and current status.",
    "rows": [
      [
        "DM-1042",
        "Demo trading",
        "USD",
        "Active"
      ],
      [
        "DM-1088",
        "Secondary example",
        "USD",
        "Restricted"
      ]
    ],
    "columns": [
      "Account",
      "Name",
      "Currency",
      "Status"
    ]
  },
  "account-overview": {
    "title": "Account overview",
    "description": "DM-1042 · USD · Virtual funds",
    "rows": [
      [
        "Balance",
        "USD 10,000.00"
      ],
      [
        "Equity",
        "USD 10,024.00"
      ],
      [
        "Used margin",
        "USD 400.00"
      ],
      [
        "Free margin",
        "USD 9,624.00"
      ]
    ],
    "columns": [
      "Metric",
      "Simulated amount"
    ]
  },
  "deposits": {
    "title": "Deposits",
    "description": "Review an illustrative virtual funding request. Real payments are unavailable.",
    "fields": [
      {
        "label": "Trading account"
      },
      {
        "label": "Amount (virtual USD)",
        "kind": "amount"
      }
    ]
  },
  "withdrawals": {
    "title": "Withdrawals",
    "description": "Preview the request layout. Demo funds cannot be withdrawn.",
    "fields": [
      {
        "label": "Trading account"
      },
      {
        "label": "Amount (virtual USD)",
        "kind": "amount"
      }
    ]
  },
  "transfers": {
    "title": "Transfers",
    "description": "Preview a transfer between eligible accounts. Transfers are outside the demo MVP.",
    "fields": [
      {
        "label": "Source account"
      },
      {
        "label": "Destination account"
      },
      {
        "label": "Amount (virtual USD)",
        "kind": "amount"
      }
    ]
  },
  "transaction-history": {
    "title": "Transaction history",
    "description": "Committed entries would appear here with their posting references.",
    "rows": [
      [
        "TX-0081",
        "Virtual funding",
        "DM-1042",
        "+10,000.00 USD",
        "Posted"
      ],
      [
        "TX-0074",
        "Virtual funding request",
        "DM-1088",
        "2,000.00 USD",
        "Under review"
      ]
    ],
    "columns": [
      "Reference",
      "Type",
      "Account",
      "Amount",
      "Fixture status"
    ]
  },
  "verification": {
    "title": "Verification",
    "description": "Fictional verification case. Use synthetic evidence in the demo.",
    "rows": [
      [
        "Contact verification",
        "Complete"
      ],
      [
        "Identity review",
        "Under review"
      ],
      [
        "Eligibility decision",
        "Pending"
      ]
    ],
    "columns": [
      "Step",
      "Fixture status"
    ]
  },
  "profile": {
    "title": "Profile",
    "description": "Review sample contact details and preferences.",
    "fields": [
      {
        "label": "Display name"
      },
      {
        "label": "Email",
        "kind": "email"
      },
      {
        "label": "Time zone"
      }
    ]
  },
  "security": {
    "title": "Security",
    "description": "Review multifactor authentication and active session controls.",
    "rows": [
      [
        "Multifactor authentication",
        "Enrollment preview"
      ],
      [
        "Current browser",
        "Active session"
      ],
      [
        "Recovery options",
        "Review required"
      ]
    ],
    "columns": [
      "Control",
      "Fixture status"
    ]
  },
  "support": {
    "title": "Support",
    "description": "Preview a request and reference an order or cash operation when applicable.",
    "fields": [
      {
        "label": "Topic"
      },
      {
        "label": "Reference"
      },
      {
        "label": "Message",
        "kind": "textarea"
      }
    ]
  }
};

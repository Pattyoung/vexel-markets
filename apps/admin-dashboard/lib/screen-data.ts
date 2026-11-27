import type { Screen } from "@vexel/ui";

export const fixtureScreens: Record<string, Screen> = {
  "": {
    "title": "Operations overview",
    "description": "Demo environment · Review market health, internal exposure and financial activity.",
    "rows": [
      [
        "09:41:02 UTC",
        "Order updated",
        "O-0724",
        "Filled fixture"
      ],
      [
        "09:45:11 UTC",
        "Position valued",
        "P-0198",
        "Mark updated"
      ]
    ],
    "columns": [
      "Time",
      "Event",
      "Reference",
      "Fixture status"
    ],
    "metrics": [
      [
        "Market data",
        "Synthetic fixture"
      ],
      [
        "Net broker exposure",
        "−20,000 EUR"
      ],
      [
        "Dealing P&L",
        "−24.00 USD"
      ],
      [
        "Reconciliation",
        "1 review pending"
      ]
    ]
  },
  "customers": {
    "title": "Customer management",
    "description": "Search synthetic customer records and ownership links.",
    "rows": [
      [
        "CU-031",
        "Alex Morgan",
        "Demo eligible",
        "DM-1042"
      ],
      [
        "CU-046",
        "Sam Okafor",
        "Review pending",
        "—"
      ]
    ],
    "columns": [
      "Customer ID",
      "Fixture identity",
      "Eligibility",
      "Account"
    ]
  },
  "accounts": {
    "title": "Account management",
    "description": "Review trading permissions and effective engine state.",
    "rows": [
      [
        "DM-1042",
        "CU-031",
        "USD",
        "Active"
      ],
      [
        "DM-1088",
        "CU-031",
        "USD",
        "Restriction pending"
      ]
    ],
    "columns": [
      "Account",
      "Owner",
      "Currency",
      "Engine status"
    ]
  },
  "verification": {
    "title": "Verification management",
    "description": "Review synthetic case status without identity documents.",
    "rows": [
      [
        "KYC-038",
        "CU-046",
        "Identity review",
        "Under review"
      ]
    ],
    "columns": [
      "Case",
      "Customer",
      "Stage",
      "Status"
    ]
  },
  "deposits-and-withdrawals": {
    "title": "Deposits and withdrawals",
    "description": "Review request state, provider evidence and ledger posting separately. Demo data is virtual.",
    "rows": [
      [
        "DP-0081",
        "Virtual credit",
        "DM-1042",
        "+10,000 USD",
        "Posted"
      ],
      [
        "WD-0090",
        "Withdrawal layout fixture",
        "DM-1088",
        "—",
        "Unavailable in demo"
      ]
    ],
    "columns": [
      "Reference",
      "Type",
      "Account",
      "Amount",
      "Status"
    ]
  },
  "trading-activity": {
    "title": "Trading activity",
    "description": "Inspect trading events and their outcome references.",
    "rows": [
      [
        "09:41:02 UTC",
        "Order updated",
        "O-0724",
        "Filled fixture"
      ],
      [
        "09:45:11 UTC",
        "Position valued",
        "P-0198",
        "Mark updated"
      ]
    ],
    "columns": [
      "Time",
      "Event",
      "Reference",
      "Fixture status"
    ]
  },
  "orders": {
    "title": "Orders",
    "description": "Trace the customer intent, quote and committed outcome.",
    "rows": [
      [
        "O-0724",
        "DM-1042",
        "Buy",
        "Q-0142",
        "E-0071",
        "Filled fixture"
      ],
      [
        "O-0728",
        "DM-1042",
        "Sell",
        "Q-0138",
        "—",
        "Stale quote rejection"
      ]
    ],
    "columns": [
      "Order",
      "Account",
      "Side",
      "Requested quote",
      "Execution",
      "Fixture outcome"
    ]
  },
  "positions": {
    "title": "Positions",
    "description": "Inspect account ownership, open size and valuation freshness.",
    "rows": [
      [
        "P-0198",
        "DM-1042",
        "EUR/USD",
        "20,000 EUR",
        "Open",
        "09:45 UTC"
      ]
    ],
    "columns": [
      "Position",
      "Account",
      "Pair",
      "Size",
      "State",
      "Marked at"
    ]
  },
  "pricing": {
    "title": "Pricing management",
    "description": "Compare external reference inputs with a broker quote fixture.",
    "rows": [
      [
        "REF-0311",
        "Q-0142",
        "EUR/USD",
        "1.08419 / 1.08423",
        "Review fixture"
      ]
    ],
    "columns": [
      "Reference input",
      "Broker quote",
      "Pair",
      "Bid / ask",
      "Status"
    ]
  },
  "spreads": {
    "title": "Spread management",
    "description": "Preview policy scope, version and approval state. Parameter values are pending approval.",
    "rows": [
      [
        "SP-DRAFT",
        "EUR/USD",
        "Draft",
        "Awaiting Dealing and Risk"
      ]
    ],
    "columns": [
      "Version",
      "Scope",
      "Stage",
      "Approval"
    ]
  },
  "market-data": {
    "title": "Market-data monitoring",
    "description": "Review provenance, sequence status and the clock used for quote freshness.",
    "rows": [
      [
        "Fixture stream",
        "EUR/USD",
        "Prior frame available",
        "Synthetic preview only"
      ]
    ],
    "columns": [
      "Source",
      "Instrument",
      "Sequence state",
      "Data type"
    ]
  },
  "internal-dealing-book": {
    "title": "Internal dealing book",
    "description": "The broker-side record mirrors customer fills and retains internal exposure.",
    "rows": [
      [
        "DB-0071",
        "E-0071",
        "Q-0142",
        "EUR/USD",
        "−20,000 EUR"
      ]
    ],
    "columns": [
      "Dealing entry",
      "Execution",
      "Used quote",
      "Pair",
      "Broker quantity"
    ]
  },
  "exposure": {
    "title": "Exposure monitoring",
    "description": "Display gross and net position sizes as of the last marked snapshot.",
    "rows": [
      [
        "EUR/USD",
        "20,000 EUR",
        "−20,000 EUR",
        "09:45 UTC"
      ]
    ],
    "columns": [
      "Pair",
      "Gross",
      "Net broker quantity",
      "As of"
    ]
  },
  "dealing-pandl": {
    "title": "Broker dealing P&L",
    "description": "Broker-side marks and realized results are tracked separately from customer balances.",
    "rows": [
      [
        "EUR/USD",
        "0.00 USD",
        "−24.00 USD",
        "09:45 UTC"
      ]
    ],
    "columns": [
      "Pair",
      "Realized",
      "Unrealized",
      "As of"
    ]
  },
  "risk": {
    "title": "Risk management",
    "description": "Review exposure controls, valuation status and pending restrictions.",
    "rows": [
      [
        "Account eligibility",
        "DM-1042",
        "Active"
      ],
      [
        "Exposure limits",
        "EUR/USD",
        "Pending policy approval"
      ],
      [
        "Trade restriction",
        "DM-1088",
        "Awaiting engine commitment"
      ]
    ],
    "columns": [
      "Control",
      "Scope",
      "Status"
    ]
  },
  "reports": {
    "title": "Reports",
    "description": "Review ledger reconciliation cutoffs, totals and disposition.",
    "rows": [
      [
        "REC-010",
        "09:45 UTC",
        "Customer book",
        "Balanced fixture"
      ],
      [
        "REC-011",
        "09:45 UTC",
        "Broker book",
        "Review pending"
      ]
    ],
    "columns": [
      "Report",
      "Cutoff",
      "Scope",
      "Fixture outcome"
    ]
  },
  "audit-logs": {
    "title": "Audit logs",
    "description": "Link actor, quote, execution and policy evidence by correlation ID.",
    "rows": [
      [
        "AUD-1130",
        "09:41:02 UTC",
        "engine-demo",
        "Order evaluated",
        "COR-0724"
      ],
      [
        "AUD-1131",
        "09:41:02 UTC",
        "engine-demo",
        "Execution committed fixture",
        "COR-0724"
      ]
    ],
    "columns": [
      "Event",
      "Time",
      "Actor",
      "Action",
      "Correlation"
    ]
  },
  "staff-permissions": {
    "title": "Staff permissions",
    "description": "Review scoped grants and designated approval roles.",
    "rows": [
      [
        "Support",
        "Customer support records",
        "Read"
      ],
      [
        "Dealing",
        "Pricing proposals",
        "Propose"
      ],
      [
        "Risk",
        "Risk policies",
        "Approve within scope"
      ],
      [
        "Audit",
        "Audit evidence",
        "Restricted read"
      ]
    ],
    "columns": [
      "Role",
      "Scope",
      "Permission"
    ]
  }
};

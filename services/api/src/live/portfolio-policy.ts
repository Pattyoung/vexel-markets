type RiskTerms=Record<string,unknown>;
const liquidationFields=["portfolioLiquidation","automation","unavailableValuation","marginCallPercent","stopOutPercent",
  "stagingLiquidation","negativeEquity","liquidationPriority","liquidationLots","maintenanceStopOut"] as const;

export function sharedPortfolioLiquidation(terms:RiskTerms[]) {
  const first=terms[0];
  return typeof first?.portfolioLiquidation==="string" && first.portfolioLiquidation.trim()!=="" &&
    first.stagingLiquidation==="enabled" && terms.every(policy=>liquidationFields.every(field=>policy[field]===first[field]));
}

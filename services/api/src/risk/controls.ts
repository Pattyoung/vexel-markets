import { amount, type Availability } from "./calculation";

const metrics = ["instrument_exposure", "aggregate_exposure", "customer_exposure", "order_volume",
  "leverage", "margin_call", "stop_out"] as const;
type Metric = typeof metrics[number];
type Value = string | { numerator: string; denominator: string };
export type Limit = { metric: Metric; scope: string; threshold: string; warning?: string; action: "alert" | "restrict" };
export type ApprovedControls = { version: string; limits: Limit[] };

// The trusted caller resolves a policy version and supplies post-order values under the same transaction locks.
// These decisions have no side effects. A restriction is an instruction to the authoritative order writer.
export function evaluateControls(policy: ApprovedControls | undefined, availability: Availability,
  values: Partial<Record<Metric, Record<string, Value>>>) {
  if (!policy?.version || !metrics.every(metric => policy.limits.some(limit => limit.metric === metric))) {
    return { status: "blocked" as const, reason: "policy_unavailable", alerts: [] };
  }
  if (availability !== "fresh") return { status: "blocked" as const, reason: availability, alerts: [] };
  const alerts = [];
  const seen = new Set<string>();
  for (const limit of policy.limits) {
    const low = limit.metric === "margin_call" || limit.metric === "stop_out";
    const key = JSON.stringify([limit.metric, limit.scope]);
    const raw = Object.hasOwn(values[limit.metric] ?? {}, limit.scope) ? values[limit.metric]?.[limit.scope] : undefined;
    if (raw === undefined) return { status: "blocked" as const, reason: "metric_unavailable", alerts: [] };
    const threshold = amount(limit.threshold);
    const warning = limit.warning === undefined ? undefined : amount(limit.warning);
    if (seen.has(key) || threshold < 0n || (warning !== undefined && (warning < 0n || (low ? warning <= threshold : warning >= threshold)))) {
      return { status: "blocked" as const, reason: "invalid_policy", alerts: [] };
    }
    seen.add(key);
    const ratio = typeof raw === "string" ? undefined : raw;
    const denominator = ratio ? amount(ratio.denominator) : 0n;
    if (ratio && denominator <= 0n) return { status: "blocked" as const, reason: "metric_unavailable", alerts: [] };
    const measured = ratio ? amount(ratio.numerator) * (10n ** 10n) : amount(raw as string);
    const exceeds = (bound: bigint) => {
      const scaled = ratio ? bound * denominator : bound;
      return low ? measured <= scaled : measured >= scaled;
    };
    if (exceeds(threshold)) alerts.push({ metric: limit.metric, scope: limit.scope, level: "breach", action: limit.action });
    else if (warning !== undefined && exceeds(warning)) alerts.push({ metric: limit.metric, scope: limit.scope, level: "warning", action: "alert" });
  }
  return { status: alerts.some(alert => alert.action === "restrict") ? "restrict" : "within_policy", version: policy.version, alerts };
}

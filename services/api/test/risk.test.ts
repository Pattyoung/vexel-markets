import { brokerRisk, customerRisk, stress, type ValuedPosition } from "../src/risk/calculation";
import { evaluateControls, type ApprovedControls } from "../src/risk/controls";

const evidence = { policyVersion: "test-only", cutoff: "2026-11-28T12:00:00Z", currency: "USD", availability: "fresh" as const };
const position: ValuedPosition = { positionId: "p1", instrumentId: "a", customerId: "c1", contractVersion: "v1", lots: "15",
  grossNotional: "100000000000000000000.01", customerFloatingPnl: "20.10", brokerFloatingPnl: "-20.10", usedMargin: "30.05" };
const inputs = { balance: "100.20", positions: [position], realizedPnl: "2.40", equityAdjustment: "-0.10", reservedFunds: "0.05", requiredMargin: "4.50" };

test("combines account balances, margin and P&L exactly", () => {
  expect(customerRisk(evidence, inputs)).toMatchObject({ balance: "100.2", realizedPnl: "2.4",
    valuation: { equity: "120.2", usedMargin: "30.05", freeMargin: "90.1", floatingPnl: "20.1",
      marginLevel: { numerator: "120.2", denominator: "30.05" }, requiredMargin: "4.5" } });
  expect(customerRisk(evidence, { ...inputs, positions: [] }).valuation?.marginLevel).toBeNull();
});

test("retains exact net and gross, customer concentration and capital ratios at high volume", () => {
  const second = { ...position, positionId: "p2", lots: "-9", grossNotional: "99999999999999999999.99", customerFloatingPnl: "-1", brokerFloatingPnl: "1" };
  const result = brokerRisk(evidence, [position, second], [{ customerId: "c2", customerPnl: "2", brokerPnl: "-2" }], "100");
  expect(result.valuation).toMatchObject({
    aggregateGrossNotional: "200000000000000000000", unrealizedPnl: "-19.1",
    capitalRelativeExposure: { numerator: "200000000000000000000", denominator: "100" },
    exposure: [{ customerLongLots: "15", customerShortLots: "9", customerNetLots: "6", brokerNetLots: "-6", grossLots: "24" }],
    customerProfitConcentration: [{ customerId: "c1", share: { numerator: "19.1", denominator: "21.1" } }, { customerId: "c2" }],
  });
});

test("stress measures sudden moves on identical positions and rejects changed scope", () => {
  const shocked = { ...position, brokerFloatingPnl: "-100.35" };
  expect(stress(evidence, [position], [{ id: "shock", positions: [shocked] }])).toMatchObject([{ brokerPnlChange: "-80.25" }]);
  expect(() => stress(evidence, [position], [{ id: "wrong", positions: [{ ...shocked, lots: "16" }] }])).toThrow("same positions");
});

test.each(["stale", "feed_unavailable", "gap_unvalidated"] as const)("withholds valuation during %s while preserving realized amounts", availability => {
  const state = { ...evidence, availability };
  expect(customerRisk(state, inputs)).toMatchObject({ realizedPnl: "2.4", valuation: null });
  expect(brokerRisk(state, [position], [], "100").valuation).toBeNull();
  expect(stress(state, [position], [])).toBeNull();
});

const limits: ApprovedControls = { version: "test-only", limits: [
  { metric: "instrument_exposure", scope: "X", threshold: "100", warning: "90", action: "restrict" },
  { metric: "aggregate_exposure", scope: "all", threshold: "500", action: "restrict" },
  { metric: "customer_exposure", scope: "c1", threshold: "100", action: "restrict" },
  { metric: "order_volume", scope: "X", threshold: "50", action: "restrict" },
  { metric: "leverage", scope: "c1", threshold: "20", action: "restrict" },
  { metric: "margin_call", scope: "c1", threshold: "1.25", warning: "1.5", action: "alert" },
  { metric: "stop_out", scope: "c1", threshold: "1", action: "restrict" },
] };
const values = {
  instrument_exposure: { X: "90" }, aggregate_exposure: { all: "200" }, customer_exposure: { c1: "20" },
  order_volume: { X: "1" }, leverage: { c1: "4" }, margin_call: { c1: { numerator: "120", denominator: "100" } },
  stop_out: { c1: { numerator: "120", denominator: "100" } },
};
test("matches configured warning boundaries and proposed margin restriction exactly", () => {
  expect(evaluateControls(limits, "fresh", values)).toMatchObject({ status: "within_policy", alerts: [
    { metric: "instrument_exposure", level: "warning" }, { metric: "margin_call", level: "breach", action: "alert" },
  ] });
  expect(evaluateControls(limits, "fresh", { ...values, stop_out: { c1: { numerator: "100", denominator: "100" } } })).toMatchObject({ status: "restrict" });
  expect(evaluateControls(limits, "fresh", { ...values, order_volume: { X: "51" } })).toMatchObject({ status: "restrict" });
});

test("fails closed for incomplete approvals, missing facts and unavailable prices", () => {
  expect(evaluateControls(undefined, "fresh", values)).toMatchObject({ status: "blocked", reason: "policy_unavailable" });
  expect(evaluateControls(limits, "fresh", {})).toMatchObject({ status: "blocked", reason: "metric_unavailable" });
  expect(evaluateControls(limits, "gap_unvalidated", values)).toMatchObject({ status: "blocked", reason: "gap_unvalidated" });
});

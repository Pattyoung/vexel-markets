import { triggerDecision, type InstructionKind, type TriggerTerms } from "../src/execution/triggers";

test.each([
  ["limit","buy",{limit:"100"},"99","fill"],
  ["limit","sell",{limit:"100"},"101","fill"],
  ["stop","buy",{trigger:"100"},"101","fill"],
  ["stop","sell",{trigger:"100"},"99","fill"],
  ["stop_limit","buy",{trigger:"100",limit:"101"},"103","arm"],
  ["stop_limit","sell",{trigger:"100",limit:"99"},"97","arm"],
] as const)("evaluates %s %s on its executable side",(kind,side,terms,mark,action)=>{
  expect(triggerDecision(kind,side,"working",terms,mark,"1")).toMatchObject({action});
});
test("rejects excessive stop gaps and preserves a stop-limit's limit after arming",()=>{
  expect(triggerDecision("stop","buy","working",{trigger:"100"},"102","1")?.action).toBe("reject");
  expect(triggerDecision("limit","sell","working",{limit:"100"},"99","1")).toBeUndefined();
  expect(triggerDecision("stop_limit","buy","armed",{trigger:"100",limit:"101"},"102","1")).toBeUndefined();
  expect(triggerDecision("stop_limit","buy","armed",{trigger:"100",limit:"101"},"101","1")?.action).toBe("fill");
});
test.each([["sell","103","98"],["buy","97","102"]] as const)("tracks favorable %s watermark and trailing stop",(side,favorable,adverse)=>{
  const terms:TriggerTerms={watermark:"100",trail:"2"};
  expect(triggerDecision("protection",side,"working",terms,favorable,"0")?.action).toBe("mark");
  expect(triggerDecision("protection",side,"working",terms,adverse,"0")?.reason).toBe("trailing_stop");
});
test("uses deterministic protective priority",()=>{
  expect(triggerDecision("protection","sell","working",{stopLoss:"99",watermark:"103",trail:"1"},"98","0")?.reason).toBe("stop_loss");
  expect(triggerDecision("protection","buy","working",{takeProfit:"95"},"94","0")?.reason).toBe("take_profit");
});

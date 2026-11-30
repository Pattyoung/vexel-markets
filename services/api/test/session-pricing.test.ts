import { price,unavailable,type Policy } from "../src/market/pricing";

test("adds approved session spread ticks, observes the cap and rejects ambiguous windows",()=>{
  const now=Date.parse("2026-11-30T10:00:00.000Z");
  const policy:Policy={tick:"0.01",spreadTicks:2,maxSpreadTicks:5,maxAgeMs:10000,
    futureSkewMs:0,maxMoveBps:100,recoveryTicks:1};
  const session={from:"2026-11-30T09:00:00.000Z",to:"2026-11-30T11:00:00.000Z",addTicks:8};
  const tick={raw:null,sourceAt:new Date(now).toISOString(),replayAt:now,receivedAt:now,epoch:"session",bid:"100",ask:"100.02"};
  expect(price(policy,unavailable("test"),tick,now).quote).toMatchObject({bid:"100",ask:"100.02"});
  expect(price({...policy,sessionSpreads:[session]},unavailable("test"),tick,now).quote).toMatchObject({bid:"99.98",ask:"100.03"});
  expect(price({...policy,sessionSpreads:[session,session]},unavailable("test"),tick,now)).toMatchObject({reason:"invalid_policy"});
});

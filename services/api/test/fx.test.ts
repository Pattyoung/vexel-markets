import { roundedConversion } from "../src/fx";

test("rounds currency ties at approved precision without binary floats", () => {
  expect(roundedConversion("14.5",[],0,"half_even")).toMatchObject({amount:"14",residualNumerator:"5",residualDenominator:"10"});
  expect(roundedConversion("-14.5",[],0,"half_away_from_zero")).toMatchObject({amount:"-15",residualNumerator:"5"});
  expect(roundedConversion("1.005",[],2,"half_even").amount).toBe("1.00");
  expect(roundedConversion("1.005",[],3,"half_even").amount).toBe("1.005");
});

test("preserves rational evidence for inverse and triangulated rates", () => {
  expect(roundedConversion("1",[{rate:"3",inverse:true}],2,"half_even"))
    .toMatchObject({amount:"0.33",numerator:"1",denominator:"3",residualNumerator:"1",residualDenominator:"300"});
  expect(roundedConversion("-0.3",[{rate:"1.2",inverse:false},{rate:"151",inverse:false}],0,"half_even"))
    .toMatchObject({amount:"-54",residualNumerator:"-36",residualDenominator:"100"});
});

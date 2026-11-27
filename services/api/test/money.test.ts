import { formatAmount, parseAmount } from "../src/money";

test("round-trips exact cents without binary floating point", () => {
  expect(formatAmount(parseAmount("0.1") + parseAmount("0.20"))).toBe("0.30");
  expect(formatAmount(parseAmount("9999999999999999.99"))).toBe("9999999999999999.99");
  expect(formatAmount(-1n)).toBe("-0.01");
});

test.each(["0", "0.00", "0.001", "1e2", "01", "-1.00", "10000000000000000", " 1.00"])("rejects invalid money input %s", value => {
  expect(() => parseAmount(value)).toThrow(RangeError);
});

export const amountPattern = /^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,2})?$/;

export function parseAmount(input: string): bigint {
  if (!amountPattern.test(input)) throw new RangeError("Expected a USD decimal string with up to two fractional digits");
  const [whole, fraction = ""] = input.split(".");
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (minor === 0n) throw new RangeError("Amount must be positive");
  return minor;
}

export function formatAmount(minor: bigint): string {
  const sign = minor < 0n ? "-" : "";
  const absolute = minor < 0n ? -minor : minor;
  return `${sign}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}

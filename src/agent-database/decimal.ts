import { TableError } from "./contracts.js";

const MAX_DIGITS = 256;

/** Keep user-entered amounts exact without relying on the platform's floating-point range. */
export function parseDecimal(raw: string): string {
  const invalid = () => new TableError("invalid_decimal", `Enter a decimal with up to ${MAX_DIGITS} digits.`);
  if (typeof raw !== "string" || raw.length > MAX_DIGITS + 3) throw invalid();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) throw invalid();
  const [whole, fraction = ""] = raw.replace(/^[+-]/, "").split(".");
  // The optional zero before the point must not make a normalized fraction too long to reload.
  const digits = whole === "0" ? fraction.length : whole.length + fraction.length;
  if (digits > MAX_DIGITS) throw invalid();
  const integer = whole.replace(/^0+/, "") || "0";
  const decimals = fraction.replace(/0+$/, "");
  const sign = raw.startsWith("-") && (integer !== "0" || decimals) ? "-" : "";
  return sign + integer + (decimals ? "." + decimals : "");
}

function decimalParts(value: string) {
  const [whole, fraction = ""] = parseDecimal(value).split(".");
  return { units: BigInt(whole + fraction), scale: fraction.length };
}

function rescale(units: bigint, places: number) {
  return places === 0 ? units : units * 10n ** BigInt(places);
}

export function compareDecimals(a: string, b: string): number {
  const left = decimalParts(a);
  const right = decimalParts(b);
  const scale = Math.max(left.scale, right.scale);
  const difference = rescale(left.units, scale - left.scale) - rescale(right.units, scale - right.scale);
  if (difference === 0n) return 0;
  return difference < 0n ? -1 : 1;
}

export function sumDecimals(values: readonly string[]): string {
  let total = 0n;
  let scale = 0;
  for (const value of values) {
    const next = decimalParts(value);
    const common = Math.max(scale, next.scale);
    total = rescale(total, common - scale) + rescale(next.units, common - next.scale);
    scale = common;
  }
  if (!scale || total === 0n) return String(total);
  const sign = total < 0n ? "-" : "";
  const digits = String(total < 0n ? -total : total).padStart(scale + 1, "0");
  const decimals = digits.slice(-scale).replace(/0+$/, "");
  return sign + digits.slice(0, -scale) + (decimals ? "." + decimals : "");
}

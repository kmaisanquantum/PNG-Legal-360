/**
 * All money is integer toea (1 PGK = 100 toea). No floating point is used for
 * stored values. GST is calculated per line with half-up rounding to the
 * nearest toea, then summed. This is documented in README and API docs and is
 * flagged for review by a qualified PNG accountant.
 */
export const MAX_TOEA = 2_147_483_647;

export function assertToea(value: number, field = "amount"): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer number of toea`);
  }
  if (value > MAX_TOEA) throw new Error(`${field} exceeds the maximum supported amount`);
  return value;
}

/** GST in toea for a net amount, half-up. rateBps 1000 = 10%. */
export function gstFor(netToea: number, rateBps: number, exempt = false): number {
  if (exempt) return 0;
  assertToea(netToea, "net");
  if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10_000) {
    throw new Error("GST rate must be basis points between 0 and 10000");
  }
  return Math.floor((netToea * rateBps + 5_000) / 10_000);
}

export function lineAmount(quantity: number, unitPriceToea: number): number {
  if (!Number.isInteger(quantity) || quantity <= 0) throw new Error("quantity must be positive");
  assertToea(unitPriceToea, "unitPriceToea");
  const amount = quantity * unitPriceToea;
  if (amount > MAX_TOEA) throw new Error("line amount exceeds maximum supported amount");
  return amount;
}

/** Minutes to billable toea at an hourly rate, half-up. */
export function amountForMinutes(minutes: number, hourlyRateToea: number): number {
  if (!Number.isInteger(minutes) || minutes < 0) throw new Error("minutes must be non-negative");
  assertToea(hourlyRateToea, "hourlyRateToea");
  return Math.floor((minutes * hourlyRateToea + 30) / 60);
}

export function formatPgk(toea: number): string {
  const sign = toea < 0 ? "-" : "";
  const abs = Math.abs(toea);
  const whole = Math.floor(abs / 100).toLocaleString("en-PG");
  return `${sign}PGK ${whole}.${String(abs % 100).padStart(2, "0")}`;
}

import Decimal from "decimal.js";

const MAX_AMOUNT = new Decimal("999999999999.99");

/** Validate non-negative inputs against the precision of the PostgreSQL money columns. */
export function isMoneyAmount(value: string): boolean {
  if (!/^\d+(\.\d{1,2})?$/.test(value.trim()) || value.trim().length > 15) return false;
  return new Decimal(value.trim()).lte(MAX_AMOUNT);
}

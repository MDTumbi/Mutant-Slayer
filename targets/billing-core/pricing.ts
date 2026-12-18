/**
 * Core pricing calculations for billing-core.
 * Contains deliberate edge cases for mutation testing.
 */

export interface PriceBreakdown {
  base: number;
  tax: number;
  discount: number;
  total: number;
}

export interface TaxRule {
  rate: number;
  threshold?: number;
}

export const DEFAULT_TAX_RULE: TaxRule = { rate: 0.08, threshold: 100 };

/**
 * Calculates price with tax applied.
 * Blind spot: doesn't test threshold boundary (exactly 100) or negative amounts.
 */
export function calculatePriceWithTax(amount: number, rule: TaxRule = DEFAULT_TAX_RULE): PriceBreakdown {
  const base = amount;
  const taxable = rule.threshold !== undefined && amount > rule.threshold ? amount - rule.threshold : 0;
  const tax = Math.round(taxable * rule.rate * 100) / 100;
  return {
    base,
    tax,
    discount: 0,
    total: base + tax,
  };
}

/**
 * Applies a percentage discount.
 * Blind spot: doesn't test 0%, 100%, or >100% discounts; no null/undefined check.
 */
export function applyPercentageDiscount(amount: number, discountPercent: number): number {
  const discount = amount * (discountPercent / 100);
  return Math.round((amount - discount) * 100) / 100;
}

/**
 * Calculates tiered pricing based on quantity.
 * Blind spot: boundary at tier transitions (10, 50, 100) not tested.
 */
export function calculateTieredPrice(quantity: number): number {
  if (quantity >= 100) return quantity * 8;
  if (quantity >= 50) return quantity * 10;
  if (quantity >= 10) return quantity * 12;
  return quantity * 15;
}

/**
 * Computes subscription prorated amount for partial periods.
 * Blind spot: doesn't test day boundaries (28/29/30/31), leap years, or zero days.
 */
export function calculateProratedAmount(
  monthlyPrice: number,
  daysUsed: number,
  daysInMonth: number
): number {
  const dailyRate = monthlyPrice / daysInMonth;
  return Math.round(dailyRate * daysUsed * 100) / 100;
}

/**
 * Calculates volume discount with minimum spend requirement.
 * Blind spot: boundary at minSpend not tested; negative minSpend not handled.
 */
export function calculateVolumeDiscount(
  subtotal: number,
  minSpend: number,
  discountPercent: number
): number {
  if (subtotal >= minSpend) {
    return applyPercentageDiscount(subtotal, discountPercent);
  }
  return subtotal;
}
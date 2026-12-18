/**
 * Discount and promotion logic for billing-core.
 * Contains deliberate edge cases for mutation testing.
 */

export interface DiscountCode {
  code: string;
  type: 'percentage' | 'fixed' | 'buy-x-get-y';
  value: number;
  minOrderValue?: number;
  maxUses?: number;
  usedCount?: number;
  expiresAt?: Date;
}

export interface LoyaltyTier {
  name: string;
  minPoints: number;
  discountPercent: number;
}

export const LOYALTY_TIERS: LoyaltyTier[] = [
  { name: 'Bronze', minPoints: 0, discountPercent: 0 },
  { name: 'Silver', minPoints: 1000, discountPercent: 5 },
  { name: 'Gold', minPoints: 5000, discountPercent: 10 },
  { name: 'Platinum', minPoints: 10000, discountPercent: 15 },
];

/**
 * Validates and applies a discount code.
 * Blind spots: 
 * - doesn't test expired codes (expiresAt === now)
 * - doesn't test maxUses boundary (usedCount === maxUses)
 * - no null check for code parameter
 * - percentage > 100 not handled
 */
export function applyDiscountCode(subtotal: number, code: DiscountCode): number {
  if (code.expiresAt && code.expiresAt < new Date()) {
    return subtotal;
  }
  if (code.maxUses !== undefined && code.usedCount !== undefined && code.usedCount >= code.maxUses) {
    return subtotal;
  }
  if (code.minOrderValue !== undefined && subtotal < code.minOrderValue) {
    return subtotal;
  }

  switch (code.type) {
    case 'percentage':
      return subtotal * (1 - code.value / 100);
    case 'fixed':
      return Math.max(0, subtotal - code.value);
    case 'buy-x-get-y':
      return subtotal; // Simplified for example
    default:
      return subtotal;
  }
}

/**
 * Determines loyalty tier from points.
 * Blind spots:
 * - boundary at exact tier thresholds (1000, 5000, 10000) not tested
 * - negative points not handled
 * - no test for points between tiers
 */
export function getLoyaltyTier(points: number): LoyaltyTier {
  if (points >= 10000) return LOYALTY_TIERS[3];
  if (points >= 5000) return LOYALTY_TIERS[2];
  if (points >= 1000) return LOYALTY_TIERS[1];
  return LOYALTY_TIERS[0];
}

/**
 * Calculates loyalty discount for a tier.
 * Blind spot: no test for tier not found (should not happen but possible).
 */
export function calculateLoyaltyDiscount(subtotal: number, tier: LoyaltyTier): number {
  return subtotal * (1 - tier.discountPercent / 100);
}

/**
 * Stacks multiple discounts (percentage then fixed).
 * Blind spots:
 * - order of operations not tested (fixed then percentage)
 * - stacking more than 2 discounts
 * - discount exceeding subtotal
 */
export function stackDiscounts(subtotal: number, discounts: Array<{ type: 'percentage' | 'fixed'; value: number }>): number {
  let result = subtotal;
  for (const d of discounts) {
    if (d.type === 'percentage') {
      result = result * (1 - d.value / 100);
    } else {
      result = Math.max(0, result - d.value);
    }
  }
  return Math.round(result * 100) / 100;
}

/**
 * Applies early payment discount.
 * Blind spots:
 * - daysEarly boundary (exactly 10, 30) not tested
 * - negative daysEarly not handled
 * - discountPercent > 100 not handled
 */
export function applyEarlyPaymentDiscount(amount: number, daysEarly: number, discountPercent: number): number {
  if (daysEarly >= 30) {
    return amount * (1 - discountPercent / 100);
  }
  if (daysEarly >= 10) {
    return amount * (1 - discountPercent / 200);
  }
  return amount;
}
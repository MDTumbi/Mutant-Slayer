/**
 * Retry and rate-limit helpers for billing-core.
 * Contains deliberate edge cases for mutation testing.
 */

export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
  retryableStatuses: number[];
}

export const DEFAULT_RETRY_OPTIONS: RetryOptions = {
  maxAttempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  backoffMultiplier: 2,
  retryableStatuses: [408, 429, 500, 502, 503, 504],
};

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  resetAt: number;
}

/**
 * Calculates delay for exponential backoff with jitter.
 * Blind spots:
 * - attempt boundary (0, maxAttempts) not tested
 * - delay exceeding maxDelayMs not tested
 * - jitter factor boundary (0, 1) not tested
 * - negative baseDelayMs not handled
 */
export function calculateBackoffDelay(
  attempt: number,
  options: RetryOptions = DEFAULT_RETRY_OPTIONS,
  jitter: number = 0.1
): number {
  const rawDelay = Math.min(
    options.baseDelayMs * Math.pow(options.backoffMultiplier, attempt),
    options.maxDelayMs
  );
  const jitterAmount = rawDelay * jitter * Math.random();
  return Math.floor(rawDelay + jitterAmount);
}

/**
 * Determines if a request should be retried based on status code.
 * Blind spots:
 * - status code boundaries (399, 400, 499, 500, 599, 600) not tested
 * - non-integer status codes not handled
 * - custom retryableStatuses edge cases
 */
export function isRetryableStatus(status: number, options: RetryOptions = DEFAULT_RETRY_OPTIONS): boolean {
  return options.retryableStatuses.includes(status);
}

/**
 * Parses rate limit headers from response.
 * Blind spots:
 * - missing headers not tested
 * - non-numeric header values not handled
 * - resetAt in past vs future not tested
 * - limit === remaining boundary not tested
 */
export function parseRateLimitHeaders(headers: Record<string, string | undefined>): RateLimitInfo | null {
  const limit = headers['x-ratelimit-limit'];
  const remaining = headers['x-ratelimit-remaining'];
  const reset = headers['x-ratelimit-reset'];

  if (!limit || !remaining || !reset) {
    return null;
  }

  return {
    limit: Number.parseInt(limit, 10),
    remaining: Number.parseInt(remaining, 10),
    resetAt: Number.parseInt(reset, 10) * 1000,
  };
}

/**
 * Calculates wait time until rate limit resets.
 * Blind spots:
 * - resetAt in past (negative wait) not tested
 * - resetAt === now boundary not tested
 * - very large resetAt values not tested
 */
export function calculateRateLimitWait(rateLimit: RateLimitInfo): number {
  const now = Date.now();
  const waitMs = rateLimit.resetAt - now;
  return waitMs > 0 ? waitMs : 0;
}

/**
 * Determines if request should proceed based on rate limit.
 * Blind spots:
 * - remaining === 0 boundary not tested
 * - remaining === limit boundary not tested
 * - negative remaining not handled
 * - limit === 0 edge case not tested
 */
export function shouldThrottle(rateLimit: RateLimitInfo): boolean {
  return rateLimit.remaining <= 0;
}

/**
 * Executes a function with retry logic.
 * Blind spots:
 * - maxAttempts === 0 not tested
 * - maxAttempts === 1 not tested
 * - function throwing non-Error not tested
 * - async function rejecting with non-Error not tested
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = DEFAULT_RETRY_OPTIONS
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < options.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === options.maxAttempts - 1) break;

      const status = error instanceof Response ? error.status : undefined;
      if (status !== undefined && !isRetryableStatus(status, options)) {
        throw error;
      }

      const delay = calculateBackoffDelay(attempt, options);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}
import type { NextFunction, Request, Response } from 'express';
import { TooManyRequestsError } from '../utils/errors.js';

interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
}

/**
 * Sliding-window log rate limiter keyed by client IP (or authenticated user).
 */
export function createRateLimiter(options: RateLimitOptions) {
  const hits = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.user?.sub ?? req.ip ?? 'anonymous';
    const now = Date.now();
    const windowStart = now - options.windowMs;

    const timestamps = (hits.get(key) ?? []).filter((ts) => ts > windowStart);

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader(
      'X-RateLimit-Remaining',
      String(Math.max(0, options.maxRequests - timestamps.length - 1))
    );

    if (timestamps.length >= options.maxRequests) {
      const oldest = timestamps[0] ?? now;
      const retryAfterSec = Math.ceil((oldest + options.windowMs - now) / 1000);
      res.setHeader('Retry-After', String(Math.max(1, retryAfterSec)));
      next(new TooManyRequestsError());
      return;
    }

    timestamps.push(now);
    hits.set(key, timestamps);
    next();
  };
}

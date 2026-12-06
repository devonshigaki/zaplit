import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockEval = vi.fn();

vi.mock('./client', () => ({
  getRedisClient: () => ({ eval: mockEval }),
}));

import { checkRateLimit } from './rate-limiter';

describe('checkRateLimit', () => {
  beforeEach(() => {
    mockEval.mockReset();
  });

  it('always emits a positive integer retryAfter even if Lua returns a legacy/stale score', async () => {
    const now = Date.now();
    // Simulate a future resetAt (e.g. +25s) returned by fixed Lua script
    mockEval.mockResolvedValueOnce([0, now + 25_000, 5]);
    const r1 = await checkRateLimit('203.0.113.10');
    expect(r1.allowed).toBe(false);
    expect(r1.retryAfter).toBeGreaterThanOrEqual(1);

    // Defensive TS clamp: even if rawResetTime <= now, retryAfter must stay >= 1 (RFC 9110)
    mockEval.mockResolvedValueOnce([0, now - 42_000, 5]);
    const r2 = await checkRateLimit('203.0.113.11');
    expect(r2.allowed).toBe(false);
    expect(r2.retryAfter).toBeGreaterThanOrEqual(1);
  });
});

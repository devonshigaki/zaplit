import { describe, it, expect } from 'vitest';
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  CircuitBreakerState,
  createCircuitBreakerConfigFromEnv,
} from './circuit-breaker.js';
import type { RedisClient, RedisResult } from './redis.js';

function createMockRedis(opts: { simulateNoscriptOnce?: boolean } = {}): RedisClient & { scriptFlushes: number } {
  const kv = new Map<string, string>();
  const zsets = new Map<string, Array<{ score: number; member: string }>>();
  let flushedOnce = Boolean(opts.simulateNoscriptOnce);
  let scriptFlushes = 0;
  return {
    get scriptFlushes() { return scriptFlushes; },
    async get(key) { return kv.get(key) ?? null; },
    async set(key, value) { kv.set(key, value); return 'OK'; },
    async del(...keys) {
      let n = 0;
      for (const k of keys) { if (kv.delete(k) || zsets.delete(k)) n += 1; }
      return n;
    },
    async incr(key) {
      const next = Number(kv.get(key) ?? '0') + 1;
      kv.set(key, String(next));
      return next;
    },
    async decr(key) {
      const next = Number(kv.get(key) ?? '0') - 1;
      kv.set(key, String(next));
      return next;
    },
    async expire() { return 1; },
    async mget(...keys) { return keys.map((k) => kv.get(k) ?? null); },
    async zadd(key, score, member) {
      const arr = zsets.get(key) ?? [];
      arr.push({ score, member });
      zsets.set(key, arr);
      return 1;
    },
    async zrange(key, start, stop) {
      const arr = [...(zsets.get(key) ?? [])].sort((a, b) => a.score - b.score);
      const end = stop < 0 ? arr.length + stop + 1 : stop + 1;
      return arr.slice(start, end).map((x) => x.member);
    },
    async zremrangebyscore(key, min, max) {
      const arr = zsets.get(key) ?? [];
      const minN = Number(min);
      const maxN = Number(max);
      const kept = arr.filter((x) => x.score < minN || x.score > maxN);
      zsets.set(key, kept);
      return arr.length - kept.length;
    },
    async llen() { return 0; },
    async lrange() { return []; },
    async lrem() { return 0; },
    async rpush() { return 0; },
    async lpush() { return 0; },
    async evalsha(_sha, numKeys, ...args): Promise<RedisResult> {
      if (flushedOnce) {
        flushedOnce = false;
        scriptFlushes += 1;
        throw new Error('NOSCRIPT No matching script. Please use EVAL.');
      }
      if (numKeys === 3) {
        const [stateKey, failuresKey, lastFailKey, thresholdRaw, nowRaw] = args;
        const st = kv.get(String(stateKey)) ?? 'CLOSED';
        if (st === 'CLOSED') {
          const fails = Number(kv.get(String(failuresKey)) ?? '0') + 1;
          kv.set(String(failuresKey), String(fails));
          if (fails >= Number(thresholdRaw)) {
            kv.set(String(stateKey), 'OPEN');
            kv.set(String(lastFailKey), String(nowRaw));
            return 'OPENED';
          }
          return 'CLOSED';
        }
        return st;
      }
      if (numKeys === 4) {
        const [stateKey, lastFailKey, halfOpenKey, successKey, nowRaw, recTimeoutRaw, halfMaxRaw] = args;
        const st = kv.get(String(stateKey)) ?? 'CLOSED';
        if (st === 'CLOSED') return ['ALLOW', 'CLOSED', '0'];
        if (st === 'OPEN') {
          const lf = Number(kv.get(String(lastFailKey)) ?? '0');
          const elapsed = Number(nowRaw) - lf;
          if (elapsed >= Number(recTimeoutRaw)) {
            kv.set(String(stateKey), 'HALF_OPEN');
            kv.set(String(halfOpenKey), '1');
            kv.set(String(successKey), '0');
            return ['ALLOW_PROBE', 'HALF_OPEN', '1'];
          }
          return ['DENY_OPEN', 'OPEN', String(Number(recTimeoutRaw) - elapsed)];
        }
        if (st === 'HALF_OPEN') {
          const cnt = Number(kv.get(String(halfOpenKey)) ?? '0');
          if (cnt >= Number(halfMaxRaw)) return ['DENY_HALF', 'HALF_OPEN', '0'];
          const next = cnt + 1;
          kv.set(String(halfOpenKey), String(next));
          return ['ALLOW_PROBE', 'HALF_OPEN', String(next)];
        }
        kv.set(String(stateKey), 'CLOSED');
        return ['ALLOW', 'CLOSED', '0'];
      }
      return 'OK';
    },
    async script() { return 'sha-mock'; },
    async quit() {},
    async ping() { return 'PONG'; },
  };
}

describe('CircuitBreaker', () => {
  it('opens after failureThreshold, serves fallback while OPEN, and closes after HALF_OPEN recovery', async () => {
    const redis = createMockRedis();
    const cfg = createCircuitBreakerConfigFromEnv('twenty-crm', redis);
    expect(cfg.name).toBe('twenty-crm');

    const breaker = new CircuitBreaker({
      name: 'twenty-crm-test',
      failureThreshold: 2,
      recoveryTimeout: 20,
      successThreshold: 2,
      halfOpenMaxCalls: 3,
      monitoringPeriod: 60_000,
      redis,
    });
    await breaker.initialize();
    expect(await breaker.getState()).toBe(CircuitBreakerState.CLOSED);

    for (let i = 0; i < 2; i++) {
      const res = await breaker.execute(async () => { throw new Error('upstream 503'); });
      expect(res.success).toBe(false);
    }
    expect(await breaker.getState()).toBe(CircuitBreakerState.OPEN);

    const fb = await breaker.execute(
      async () => 'live',
      async () => 'queued-dlq',
    );
    expect(fb.success).toBe(true);
    expect(fb.fallbackUsed).toBe(true);
    expect(fb.data).toBe('queued-dlq');

    const noFb = await breaker.execute(async () => 'live');
    expect(noFb.success).toBe(false);
    expect(noFb.error).toBeInstanceOf(CircuitBreakerOpenError);

    await new Promise((r) => setTimeout(r, 30));
    const probe1 = await breaker.execute(async () => 'ok-1');
    const probe2 = await breaker.execute(async () => 'ok-2');
    expect(probe1.success).toBe(true);
    expect(probe2.success).toBe(true);
    expect(await breaker.getState()).toBe(CircuitBreakerState.CLOSED);

    const snap = await breaker.getStateSnapshot();
    expect(snap.windowStats.total).toBeGreaterThanOrEqual(4);
  });

  it('enforces atomic HALF_OPEN probe cap across 20 concurrent callers, key prefix isolation, and NOSCRIPT reload', async () => {
    const redis = createMockRedis({ simulateNoscriptOnce: true });
    const breakerA = new CircuitBreaker({
      name: 'crm-a',
      failureThreshold: 1,
      recoveryTimeout: 10,
      successThreshold: 3,
      halfOpenMaxCalls: 3,
      monitoringPeriod: 60_000,
      redis,
    });
    const breakerB = new CircuitBreaker({
      name: 'crm-b',
      failureThreshold: 1,
      recoveryTimeout: 10,
      successThreshold: 3,
      halfOpenMaxCalls: 3,
      monitoringPeriod: 60_000,
      redis,
    });
    await breakerA.initialize();
    await breakerB.initialize();

    await breakerA.execute(async () => { throw new Error('trip A'); });
    expect(redis.scriptFlushes).toBe(1);
    expect(await breakerA.getState()).toBe(CircuitBreakerState.OPEN);
    expect(await breakerB.getState()).toBe(CircuitBreakerState.CLOSED);

    await new Promise((r) => setTimeout(r, 20));
    let executed = 0;
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        breakerA.execute(async () => {
          executed += 1;
          await new Promise((r) => setTimeout(r, 20));
          return 'ok';
        }),
      ),
    );
    expect(executed).toBe(3);
    expect(results.filter((r) => r.success).length).toBe(3);
    expect(results.filter((r) => !r.success).length).toBe(17);
  });
});

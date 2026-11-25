import { query } from "./client";

export type RateLimitHit = {
  /** Number of hits in the current window, including this one. */
  count: number;
  /** Seconds until the current window ends. */
  retryAfterSec: number;
};

export type RateLimitStore = {
  hit(key: string, windowSec: number): Promise<RateLimitHit>;
};

/**
 * Shared, atomic fixed-window counter in PostgreSQL. One upsert per hit, so it is correct
 * across concurrent requests and across multiple app instances.
 */
export const rateLimitStorePg: RateLimitStore = {
  async hit(key, windowSec) {
    const res = await query<{ count: number; retry_after: number }>(
      `INSERT INTO rate_limits (key, window_start, count)
       VALUES ($1, NOW(), 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE
           WHEN rate_limits.window_start <= NOW() - make_interval(secs => $2::double precision)
           THEN 1 ELSE rate_limits.count + 1 END,
         window_start = CASE
           WHEN rate_limits.window_start <= NOW() - make_interval(secs => $2::double precision)
           THEN NOW() ELSE rate_limits.window_start END
       RETURNING count,
         EXTRACT(EPOCH FROM (window_start + make_interval(secs => $2::double precision) - NOW())) AS retry_after`,
      [key, windowSec],
    );
    const row = res.rows[0];
    // Opportunistic cleanup so the table cannot grow without bound.
    if (Math.random() < 0.01) {
      void query(`DELETE FROM rate_limits WHERE window_start < NOW() - INTERVAL '1 day'`).catch(
        () => undefined,
      );
    }
    return {
      count: Number(row.count),
      retryAfterSec: Math.max(1, Math.ceil(Number(row.retry_after))),
    };
  },
};

type Entry = { count: number; windowStart: number };
const MAX_MEMORY_KEYS = 10_000;
const memory = new Map<string, Entry>();

/** Per-process counter. Used for JSON/dev/test only — NOT shared across instances. */
export const rateLimitStoreMemory: RateLimitStore & { reset(): void } = {
  async hit(key, windowSec) {
    const now = Date.now();
    const windowMs = windowSec * 1000;
    let entry = memory.get(key);
    if (!entry || now - entry.windowStart >= windowMs) {
      if (memory.size >= MAX_MEMORY_KEYS) {
        for (const [k, v] of memory) {
          if (now - v.windowStart >= windowMs) memory.delete(k);
        }
        if (memory.size >= MAX_MEMORY_KEYS) memory.clear();
      }
      entry = { count: 0, windowStart: now };
      memory.set(key, entry);
    }
    entry.count += 1;
    return {
      count: entry.count,
      retryAfterSec: Math.max(1, Math.ceil((entry.windowStart + windowMs - now) / 1000)),
    };
  },
  reset() {
    memory.clear();
  },
};

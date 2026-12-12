import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pg = vi.hoisted(() => ({ hit: vi.fn() }));
vi.mock("@/lib/db/rateLimits", async (orig) => {
  const actual = await orig<typeof import("@/lib/db/rateLimits")>();
  return { ...actual, rateLimitStorePg: { hit: (...a: unknown[]) => pg.hit(...a) } };
});

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  checkRateLimit,
  enforceRateLimit,
  getClientIp,
  RATE_LIMIT_KEY_MAX_LENGTH,
  RATE_RULE_NAME_MAX_LENGTH,
  tooManyRequests,
} from "@/lib/rateLimit";

const rule = (over: Partial<Parameters<typeof checkRateLimit>[0][number]> = {}) => ({
  name: "t:rule",
  id: "who",
  limit: 3,
  windowSec: 60,
  ...over,
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  pg.hit.mockReset();
});

describe("checkRateLimit (memory store)", () => {
  it("allows up to the limit then blocks", async () => {
    for (let i = 0; i < 3; i++) expect((await checkRateLimit([rule()])).limited).toBe(false);
    const blocked = await checkRateLimit([rule()]);
    expect(blocked.limited).toBe(true);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect(blocked.retryAfterSec).toBeLessThanOrEqual(60);
  });

  it("tracks different ids and rule names independently", async () => {
    for (let i = 0; i < 4; i++) await checkRateLimit([rule()]);
    expect((await checkRateLimit([rule({ id: "someone-else" })])).limited).toBe(false);
    expect((await checkRateLimit([rule({ name: "t:other" })])).limited).toBe(false);
  });

  it("is case-insensitive for ids", async () => {
    for (let i = 0; i < 3; i++) await checkRateLimit([rule({ id: "A@B.com" })]);
    expect((await checkRateLimit([rule({ id: "a@b.COM" })])).limited).toBe(true);
  });

  it("resets after the window passes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    for (let i = 0; i < 4; i++) await checkRateLimit([rule()]);
    expect((await checkRateLimit([rule()])).limited).toBe(true);
    vi.setSystemTime(new Date("2026-01-01T00:01:01Z"));
    expect((await checkRateLimit([rule()])).limited).toBe(false);
  });

  it("limits when any one of several rules is exceeded", async () => {
    const rules = [rule({ name: "t:a", limit: 1 }), rule({ name: "t:b", limit: 10 })];
    expect((await checkRateLimit(rules)).limited).toBe(false);
    expect((await checkRateLimit(rules)).limited).toBe(true);
  });
});

describe("store selection and failure handling", () => {
  beforeEach(() => vi.stubEnv("DATABASE_URL", "postgresql://user:pw@localhost:5432/db"));

  it("uses the shared PostgreSQL store when DATABASE_URL is set", async () => {
    pg.hit.mockResolvedValue({ count: 9, retryAfterSec: 42 });
    const res = await checkRateLimit([rule({ limit: 3 })]);
    expect(pg.hit).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ limited: true, retryAfterSec: 42 });
  });

  it("never stores the raw identifier in the key", async () => {
    pg.hit.mockResolvedValue({ count: 1, retryAfterSec: 1 });
    await checkRateLimit([rule({ id: "student@example.test" })]);
    const key = pg.hit.mock.calls[0][0] as string;
    expect(key.startsWith("t:rule:")).toBe(true);
    expect(key).not.toContain("student");
    expect(key.length).toBeLessThanOrEqual(100);
  });

  it("fails open (allows the request) when the store errors", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    pg.hit.mockRejectedValue(new Error("relation rate_limits does not exist"));
    expect((await checkRateLimit([rule()])).limited).toBe(false);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("rule name validation", () => {
  beforeEach(() => vi.stubEnv("DATABASE_URL", "postgresql://user:pw@localhost:5432/db"));

  it("derives the maximum name length (67) from the key column and digest suffix", () => {
    expect(RATE_LIMIT_KEY_MAX_LENGTH).toBe(100);
    expect(RATE_RULE_NAME_MAX_LENGTH).toBe(67);
  });

  it("accepts a name of the maximum length and the resulting key fits the column", async () => {
    pg.hit.mockResolvedValue({ count: 1, retryAfterSec: 1 });
    const name = "a".repeat(RATE_RULE_NAME_MAX_LENGTH);
    expect((await checkRateLimit([rule({ name })])).limited).toBe(false);
    expect((pg.hit.mock.calls[0][0] as string).length).toBe(RATE_LIMIT_KEY_MAX_LENGTH);
  });

  it("rejects the first invalid length before touching the store", async () => {
    const name = "a".repeat(RATE_RULE_NAME_MAX_LENGTH + 1);
    await expect(checkRateLimit([rule({ name })])).rejects.toThrow(/maximum is 67/);
    expect(pg.hit).not.toHaveBeenCalled();
  });

  it("rejects an empty name, and validates every rule before counting any", async () => {
    await expect(checkRateLimit([rule({ name: "" })])).rejects.toThrow(/non-empty/);
    await expect(
      checkRateLimit([rule(), rule({ name: "x".repeat(68) })]),
    ).rejects.toThrow();
    expect(pg.hit).not.toHaveBeenCalled();
  });

  it("keeps schema.sql's key column in sync with the constant", () => {
    const schema = readFileSync(path.join(process.cwd(), "src/lib/db/schema.sql"), "utf8");
    const m = schema.match(/CREATE TABLE IF NOT EXISTS rate_limits\s*\(\s*key\s+VARCHAR\((\d+)\)/i);
    expect(Number(m?.[1])).toBe(RATE_LIMIT_KEY_MAX_LENGTH);
  });

  it("every rule name used under src/app/api is within the limit", () => {
    const root = path.join(process.cwd(), "src/app/api");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(root);
    const names = files.flatMap((f) =>
      [...readFileSync(f, "utf8").matchAll(/\bname:\s*["'`]([^"'`]+)["'`]/g)].map((x) => x[1]),
    );
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(n.length).toBeLessThanOrEqual(RATE_RULE_NAME_MAX_LENGTH);
  });
});

describe("getClientIp", () => {
  const req = (h: Record<string, string>) => new Request("http://x", { headers: h });

  it("uses the right-most X-Forwarded-For entry by default (client-supplied values are ignored)", () => {
    expect(getClientIp(req({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" }))).toBe("203.0.113.9");
  });

  it("honours TRUSTED_PROXY_HOPS", () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "2");
    expect(getClientIp(req({ "x-forwarded-for": "6.6.6.6, 203.0.113.9, 10.0.0.1" }))).toBe(
      "203.0.113.9",
    );
  });

  it("falls back to x-real-ip, then 'unknown'", () => {
    expect(getClientIp(req({ "x-real-ip": "198.51.100.7" }))).toBe("198.51.100.7");
    expect(getClientIp(req({}))).toBe("unknown");
  });
});

describe("429 response", () => {
  it("has status, Retry-After header and a stable code", async () => {
    const res = tooManyRequests(125);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("125");
    const body = await res.json();
    expect(body.code).toBe("RATE_LIMITED");
    expect(body.error).toMatch(/3 minutes/);
  });

  it("enforceRateLimit returns null while under the limit", async () => {
    expect(await enforceRateLimit([rule()])).toBeNull();
  });
});

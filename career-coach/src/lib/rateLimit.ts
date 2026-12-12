import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import {
  rateLimitStoreMemory,
  rateLimitStorePg,
  type RateLimitStore,
} from "./db/rateLimits";

export type RateRule = {
  /** Rule name, e.g. "login:ip". Part of the storage key. */
  name: string;
  /** What is being limited (an IP, an email, a user id). Hashed before storage. */
  id: string;
  limit: number;
  windowSec: number;
};

export type RateLimitResult = { limited: boolean; retryAfterSec: number };

/** Shared PostgreSQL store when DATABASE_URL is set; per-process memory otherwise (JSON/dev/test). */
function store(): RateLimitStore {
  return process.env.DATABASE_URL ? rateLimitStorePg : rateLimitStoreMemory;
}

/** rate_limits.key is VARCHAR(100) (schema.sql). */
export const RATE_LIMIT_KEY_MAX_LENGTH = 100;
/** Storage key is `${name}:${32 hex chars}`, so the name may use the remaining characters. */
export const RATE_RULE_NAME_MAX_LENGTH = RATE_LIMIT_KEY_MAX_LENGTH - 1 - 32;

/**
 * Programmer-error guard: a rule name that would not fit the key column makes every insert fail,
 * and the fail-open store handling would then silently disable that limit. Throw instead, before
 * any store is touched.
 */
function assertValidRule(rule: RateRule) {
  if (typeof rule.name !== "string" || rule.name.length === 0) {
    throw new Error("[rate-limit] rule name must be a non-empty string");
  }
  if (rule.name.length > RATE_RULE_NAME_MAX_LENGTH) {
    throw new Error(
      `[rate-limit] rule name "${rule.name}" is ${rule.name.length} characters; the maximum is ${RATE_RULE_NAME_MAX_LENGTH}`,
    );
  }
}

function storageKey(rule: RateRule) {
  const digest = createHash("sha256").update(rule.id.toLowerCase()).digest("hex").slice(0, 32);
  return `${rule.name}:${digest}`;
}

/**
 * Client IP behind a reverse proxy. The proxy appends the address it saw to X-Forwarded-For, so
 * the entry TRUSTED_PROXY_HOPS from the right (default 1) is the one we can trust; anything to
 * its left is client-supplied and spoofable.
 */
export function getClientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      const hops = Math.max(1, Number(process.env.TRUSTED_PROXY_HOPS) || 1);
      return parts[Math.max(0, parts.length - hops)];
    }
  }
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

/**
 * Counts one hit against every rule. If the store fails the request is allowed (fail-open) and
 * the error is logged, so a rate-limit outage can never lock everyone out of login.
 */
export async function checkRateLimit(rules: RateRule[]): Promise<RateLimitResult> {
  for (const rule of rules) assertValidRule(rule);
  let limited = false;
  let retryAfterSec = 0;
  for (const rule of rules) {
    try {
      const hit = await store().hit(storageKey(rule), rule.windowSec);
      if (hit.count > rule.limit) {
        limited = true;
        retryAfterSec = Math.max(retryAfterSec, hit.retryAfterSec);
      }
    } catch (e) {
      console.error("[rate-limit] store error, allowing request:", e instanceof Error ? e.message : e);
    }
  }
  return { limited, retryAfterSec };
}

export function tooManyRequests(retryAfterSec: number) {
  const minutes = Math.max(1, Math.ceil(retryAfterSec / 60));
  return NextResponse.json(
    {
      error: `Too many attempts. Please try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
      code: "RATE_LIMITED",
    },
    { status: 429, headers: { "Retry-After": String(retryAfterSec) } },
  );
}

/** Returns a 429 response when any rule is exceeded, otherwise null. */
export async function enforceRateLimit(rules: RateRule[]): Promise<NextResponse | null> {
  const result = await checkRateLimit(rules);
  return result.limited ? tooManyRequests(result.retryAfterSec) : null;
}

export function __resetRateLimitsForTests() {
  rateLimitStoreMemory.reset();
}

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getStorageBackend } from "@/lib/db/client";

afterEach(() => vi.unstubAllEnvs());

function env(vars: Record<string, string | undefined>) {
  for (const k of ["DATABASE_URL", "STORAGE_BACKEND", "NEXT_PHASE", "NODE_ENV"]) {
    vi.stubEnv(k, vars[k] as string);
    if (vars[k] === undefined) delete process.env[k];
  }
}

describe("getStorageBackend", () => {
  it("rejects STORAGE_BACKEND=json in production", () => {
    env({ NODE_ENV: "production", STORAGE_BACKEND: "json" });
    expect(() => getStorageBackend()).toThrow(/not allowed in production/);
  });

  it("rejects an unconfigured production database", () => {
    env({ NODE_ENV: "production" });
    expect(() => getStorageBackend()).toThrow(/DATABASE_URL is required in production/);
  });

  it("uses PostgreSQL in production when DATABASE_URL is set, even if STORAGE_BACKEND=json", () => {
    env({ NODE_ENV: "production", DATABASE_URL: "postgresql://u:p@h:5432/d", STORAGE_BACKEND: "json" });
    expect(getStorageBackend()).toBe("postgres");
  });

  it("still allows JSON storage in development and test", () => {
    env({ NODE_ENV: "development", STORAGE_BACKEND: "json" });
    expect(getStorageBackend()).toBe("json");
    env({ NODE_ENV: "test", STORAGE_BACKEND: "json" });
    expect(getStorageBackend()).toBe("json");
  });

  it("exempts the production build phase (CI builds without a database)", () => {
    env({ NODE_ENV: "production", STORAGE_BACKEND: "json", NEXT_PHASE: "phase-production-build" });
    expect(getStorageBackend()).toBe("json");
  });

  it("requires explicit configuration outside production too", () => {
    env({ NODE_ENV: "development" });
    expect(() => getStorageBackend()).toThrow(/No database configured/);
  });
});

describe("instrumentation register()", () => {
  const STRONG = "k3Jx9vQ2mZpL7wRtYb4NhD8sFa1CeUg6oXiVq0TzMjA5BnW";

  it("fails boot in production when only JSON storage is configured", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_SECRET", STRONG);
    vi.stubEnv("STORAGE_BACKEND", "json");
    delete process.env.DATABASE_URL;
    delete process.env.NEXT_PHASE;
    const { register } = await import("@/instrumentation");
    await expect(register()).rejects.toThrow(/not allowed in production/);
  });

  it("boots in production with a strong secret and DATABASE_URL", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_SECRET", STRONG);
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@h:5432/d");
    delete process.env.NEXT_PHASE;
    const { register } = await import("@/instrumentation");
    await expect(register()).resolves.toBeUndefined();
  });

  describe("TRIAL_MINUTES validation at boot", () => {
    // access.ts evaluates TRIAL_MINUTES on import, so every case needs a fresh module graph.
    async function bootWith(trialMinutes: string | undefined) {
      vi.resetModules();
      vi.stubEnv("NEXT_RUNTIME", "nodejs");
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("AUTH_SECRET", STRONG);
      vi.stubEnv("DATABASE_URL", "postgresql://u:p@h:5432/d");
      delete process.env.NEXT_PHASE;
      vi.stubEnv("TRIAL_MINUTES", trialMinutes as string);
      if (trialMinutes === undefined) delete process.env.TRIAL_MINUTES;
      const { register } = await import("@/instrumentation");
      return register();
    }

    afterEach(() => vi.resetModules());

    it("rejects boot in production when TRIAL_MINUTES is invalid", async () => {
      await expect(bootWith("abc")).rejects.toThrow(/TRIAL_MINUTES/);
    });

    it("rejects boot in production for zero and negative values", async () => {
      await expect(bootWith("0")).rejects.toThrow(/TRIAL_MINUTES/);
      await expect(bootWith("-5")).rejects.toThrow(/TRIAL_MINUTES/);
    });

    it("boots in production with the configured 10080 minutes", async () => {
      await expect(bootWith("10080")).resolves.toBeUndefined();
      const { TRIAL_MINUTES } = await import("@/lib/access");
      expect(TRIAL_MINUTES).toBe(10080);
    });

    it("boots in production with TRIAL_MINUTES unset and keeps the 7-day pilot default", async () => {
      await expect(bootWith(undefined)).resolves.toBeUndefined();
      const { TRIAL_MINUTES } = await import("@/lib/access");
      expect(TRIAL_MINUTES).toBe(10080);
    });
  });
});

describe("/api/test/pro removal", () => {
  const src = path.resolve(__dirname, "../..");

  function walk(dir: string, out: string[] = []) {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (/\.(ts|tsx)$/.test(name) && !full.includes("__tests__")) out.push(full);
    }
    return out;
  }

  it("has no test/pro route handler", () => {
    const routes = walk(path.join(src, "app/api")).map((f) => f.replace(/\\/g, "/"));
    expect(routes.some((f) => f.includes("/api/test/"))).toBe(false);
  });

  it("is not referenced anywhere in application source", () => {
    const offenders = walk(src).filter((f) => /api\/test\/pro|ALLOW_TEST_PRO/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});

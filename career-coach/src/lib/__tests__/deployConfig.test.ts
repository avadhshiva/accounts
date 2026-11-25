import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Tests run with cwd = career-coach/; render.yaml lives one level up (repo root).
const appDir = process.cwd();
const renderYaml = readFileSync(path.join(appDir, "..", "render.yaml"), "utf8");
const schemaSql = readFileSync(path.join(appDir, "src/lib/db/schema.sql"), "utf8");
const migrateScript = readFileSync(path.join(appDir, "scripts/db-migrate.ts"), "utf8");

/** Returns the body of one envVars entry (from its `- key:` line to the next entry). */
function envEntry(key: string): string | null {
  const re = new RegExp(`- key: ${key}\\r?\\n((?:[ \\t]+(?!- key:).*\\r?\\n?)*)`);
  const m = renderYaml.match(re);
  return m ? m[1] : null;
}

const yamlWithoutComments = renderYaml
  .split(/\r?\n/)
  .filter((l) => !l.trim().startsWith("#"))
  .join("\n");

describe("render.yaml", () => {
  it("runs migrations before starting the server, so a failed migration blocks startup", () => {
    expect(yamlWithoutComments).toMatch(/startCommand:\s*npm run db:migrate && npm start\s*$/m);
  });

  it("declares externally supplied secrets with sync: false and no inline value", () => {
    for (const key of [
      "DATABASE_URL",
      "INVITE_CODES",
      "GEMINI_API_KEY",
      "OPENAI_API_KEY",
      "EMAIL_PROVIDER",
      "BREVO_API_KEY",
      "BREVO_SENDER_EMAIL",
      "NEXT_PUBLIC_APP_URL",
    ]) {
      const body = envEntry(key);
      expect(body, `${key} must be declared`).not.toBeNull();
      expect(body, `${key} must use sync: false`).toMatch(/sync:\s*false/);
      expect(body, `${key} must not carry a value`).not.toMatch(/\bvalue:/);
    }
  });

  it("generates AUTH_SECRET and pins the proxy hop count", () => {
    expect(envEntry("AUTH_SECRET")).toMatch(/generateValue:\s*true/);
    expect(envEntry("TRUSTED_PROXY_HOPS")).toMatch(/value:\s*"1"/);
  });

  it("does not reintroduce the removed test-pro flag or a stale branch", () => {
    expect(renderYaml).not.toMatch(/ALLOW_TEST_PRO/);
    expect(renderYaml).not.toMatch(/cursor\//);
  });

  it("is the only deployment config (no Railway)", () => {
    expect(existsSync(path.join(appDir, "railway.json"))).toBe(false);
  });
});

describe("schema.sql (migration safety)", () => {
  const sql = schemaSql
    .split(/\r?\n/)
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");

  it("is additive only: no DROP, ALTER, DELETE, TRUNCATE or UPDATE", () => {
    // Foreign-key clauses (ON DELETE CASCADE / SET NULL) are declarations, not data changes.
    const statements = sql.replace(/\bON\s+(DELETE|UPDATE)\b/gi, "");
    expect(statements).not.toMatch(/\b(DROP|ALTER|DELETE|TRUNCATE|UPDATE)\b/i);
  });

  it("is idempotent: every CREATE uses IF NOT EXISTS", () => {
    const creates = sql.match(/\bCREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\b[^;]*/gi) ?? [];
    expect(creates.length).toBeGreaterThan(0);
    for (const stmt of creates) expect(stmt).toMatch(/IF NOT EXISTS/i);
  });

  it("creates the rate_limits table and its index", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS rate_limits/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits/i);
  });
});

describe("migration runtime", () => {
  const pkg = JSON.parse(readFileSync(path.join(appDir, "package.json"), "utf8"));
  const clientSrc = readFileSync(path.join(appDir, "src/lib/db/client.ts"), "utf8");

  it("keeps tsx a runtime dependency so the start-time migration can always run", () => {
    expect(pkg.dependencies?.tsx).toBeTruthy();
    expect(pkg.devDependencies?.tsx).toBeUndefined();
  });

  it("uses a finite database connection timeout", async () => {
    const { DB_CONNECTION_TIMEOUT_MS } = await import("@/lib/db/client");
    expect(Number.isFinite(DB_CONNECTION_TIMEOUT_MS)).toBe(true);
    expect(DB_CONNECTION_TIMEOUT_MS).toBeGreaterThan(0);
    expect(clientSrc).toMatch(/connectionTimeoutMillis:\s*DB_CONNECTION_TIMEOUT_MS/);
  });
});

describe("db-migrate script", () => {
  it("exits non-zero on failure so `&& npm start` never runs", () => {
    expect(migrateScript).toMatch(/process\.exitCode\s*=\s*1/);
    expect(migrateScript).toMatch(/DATABASE_URL is required/);
  });
});

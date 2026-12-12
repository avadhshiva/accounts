import { afterEach, describe, expect, it, vi } from "vitest";
import { LOGOUT_FAILED_MESSAGE, requestLogout, runLogout } from "@/lib/logout";
import { SessionRevocationError } from "@/lib/auth";

afterEach(() => vi.restoreAllMocks());

const fakeFetch = (impl: () => Promise<Response>) => vi.fn(impl) as unknown as typeof fetch;

describe("requestLogout (client path)", () => {
  it("treats a 200 as signed out and posts to the logout route", async () => {
    const f = fakeFetch(async () => Response.json({ ok: true }));
    await expect(requestLogout(f)).resolves.toEqual({ ok: true });
    expect(f).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });
  });

  it("treats a 503 as a failure with a safe message that does not echo the server body", async () => {
    const f = fakeFetch(async () => Response.json({ error: "db-host.internal:5432 refused" }, { status: 503 }));
    const r = await requestLogout(f);
    expect(r).toEqual({ ok: false, message: LOGOUT_FAILED_MESSAGE });
    expect(JSON.stringify(r)).not.toContain("db-host");
  });

  it("treats other non-2xx statuses as failures", async () => {
    for (const status of [400, 401, 500]) {
      const r = await requestLogout(fakeFetch(async () => new Response("x", { status })));
      expect(r.ok).toBe(false);
    }
  });

  it("treats a network error as a failure instead of throwing", async () => {
    const r = await requestLogout(fakeFetch(async () => { throw new TypeError("Failed to fetch"); }));
    expect(r).toEqual({ ok: false, message: LOGOUT_FAILED_MESSAGE });
  });

  it("tells the user they are still signed in and can retry", () => {
    expect(LOGOUT_FAILED_MESSAGE).toMatch(/still signed in/);
    expect(LOGOUT_FAILED_MESSAGE).toMatch(/try again/i);
  });
});

describe("runLogout (server-action path)", () => {
  it("returns ok when revocation succeeds", async () => {
    const destroy = vi.fn(async () => undefined);
    await expect(runLogout(destroy)).resolves.toEqual({ ok: true });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("catches a SessionRevocationError and returns a safe failure instead of throwing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cause = new Error("connection refused to db-host.internal:5432");
    const r = await runLogout(async () => {
      throw new SessionRevocationError("Session revocation failed", { cause });
    });
    expect(r).toEqual({ ok: false, message: LOGOUT_FAILED_MESSAGE });
    expect(JSON.stringify(r)).not.toContain("db-host");
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("catches unexpected errors too, and never reports them as success", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await runLogout(async () => { throw "boom"; });
    expect(r.ok).toBe(false);
  });
});

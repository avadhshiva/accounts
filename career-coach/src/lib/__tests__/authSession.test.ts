import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SignJWT, errors, jwtVerify } from "jose";
import { ResponseCookies } from "next/dist/server/web/spec-extension/cookies";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

/**
 * Session and cookie security tests.
 *
 * Only `next/headers` is replaced (an in-memory cookie jar). Everything else is the real
 * implementation: auth.ts, jose, bcrypt, the login / logout / reset-password route handlers and
 * the JSON repositories. vitest.setup.ts points storage at a unique temp directory and removes
 * DATABASE_URL, so no database, Render, Supabase or real user data is involved.
 */

const jar = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    // the explicit type keeps the cookie options visible as mock.calls[n][2] to the assertions
    set: vi.fn<(name: string, value: string, options?: unknown) => void>((name, value) => {
      store.set(name, value);
    }),
    get: vi.fn((name: string) => (store.has(name) ? { name, value: store.get(name)! } : undefined)),
    delete: vi.fn((name: string) => {
      store.delete(name);
    }),
  };
});
vi.mock("next/headers", () => ({ cookies: async () => jar }));

import { POST as loginPOST } from "@/app/api/auth/login/route";
import { POST as logoutPOST } from "@/app/api/auth/logout/route";
import { POST as resetPOST } from "@/app/api/auth/reset-password/route";
import { createSession, destroySession, getSessionUser, hashPassword, monthKey } from "@/lib/auth";
import { getAuthSecret } from "@/lib/authSecret";
import { getStorageBackend, passwordResetRepo, userRepo } from "@/lib/db";
import type { User } from "@/lib/types";

const COOKIE = "pathly_session";
const THIRTY_DAYS_SEC = 60 * 60 * 24 * 30;
const PASSWORD = "Str0ng!Pass";
const NEW_PASSWORD = "N3w!Passw0rd";

const key = (secret = getAuthSecret()) => new TextEncoder().encode(secret);
const nowSec = () => Math.floor(Date.now() / 1000);

let seq = 0;
async function makeUser(over: Partial<User> = {}): Promise<User> {
  seq += 1;
  const now = new Date().toISOString();
  return userRepo.create({
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    name: "Test User",
    email: `session-user-${seq}@example.test`,
    passwordHash: await hashPassword(PASSWORD),
    plan: "pro",
    access: "trial",
    trialStartedAt: "",
    sessionVersion: 1,
    createdAt: now,
    updatedAt: now,
    usage: { resumeAnalyses: 0, mockInterviews: 0, monthKey: monthKey() },
    ...over,
  });
}

async function signToken(
  claims: Record<string, unknown>,
  opts: { secret?: string; iat?: number; exp?: number; alg?: string } = {},
) {
  const iat = opts.iat ?? nowSec();
  return new SignJWT(claims)
    .setProtectedHeader({ alg: opts.alg ?? "HS256" })
    .setIssuedAt(iat)
    .setExpirationTime(opts.exp ?? iat + THIRTY_DAYS_SEC)
    .sign(key(opts.secret));
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const decodePart = (p: string) => JSON.parse(Buffer.from(p, "base64url").toString("utf8"));

/** Present a token to getSessionUser by placing it in the cookie jar. */
function present(token: string) {
  jar.store.clear();
  jar.store.set(COOKIE, token);
}

const lastToken = () => jar.store.get(COOKIE) as string;

const loginReq = (email: string, password: string) =>
  new Request("http://x/api/auth/login", {
    method: "POST",
    headers: { "x-forwarded-for": "203.0.113.77" },
    body: JSON.stringify({ email, password }),
  });

const resetReq = (token: string, password: string) =>
  new Request("http://x/api/auth/reset-password", {
    method: "POST",
    headers: { "x-forwarded-for": "203.0.113.78" },
    body: JSON.stringify({ token, password }),
  });

async function issueResetToken(user: User, expiresInMs = 60 * 60 * 1000) {
  const token = randomBytes(32).toString("hex");
  await passwordResetRepo.createToken({
    token,
    userId: user.id,
    email: user.email,
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    createdAt: new Date().toISOString(),
  });
  return token;
}

/**
 * getSessionUser() catches every error and returns null (audit P3-5), so `toBeNull()` alone would
 * also pass if jose, the secret or the repository broke. Rejection tests therefore prove WHY the
 * session was rejected, by observing the two stages independently of the swallowed result:
 *   1. the JWT stage: jwtVerify run directly must fail with a jose error (a specific class where
 *      the cause is certain), and the repository must never have been consulted;
 *   2. the user stage: jwtVerify must succeed, the repository lookup must have been made and have
 *      RESOLVED (not thrown) to the stored user, whose session version explains the rejection.
 * No console output is inspected.
 */
let findByIdSpy: MockInstance<typeof userRepo.findById>;

beforeEach(() => {
  jar.store.clear();
  jar.set.mockClear();
  jar.get.mockClear();
  jar.delete.mockClear();
  findByIdSpy = vi.spyOn(userRepo, "findById"); // pass-through: the real repository still runs
});

afterEach(() => {
  findByIdSpy.mockRestore();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Runs jwtVerify directly with the auth secret; returns the error it threw, or undefined if valid. */
async function joseFailure(token: string): Promise<unknown> {
  try {
    await jwtVerify(token, key());
  } catch (e) {
    return e;
  }
  return undefined;
}

/** Rejected at the JWT stage: jose itself refuses the token and the repository is never reached. */
async function expectRejectedByJose(
  token: string,
  errorClass: new (...args: never[]) => Error = errors.JOSEError,
) {
  present(token);
  expect(await joseFailure(token)).toBeInstanceOf(errorClass);
  findByIdSpy.mockClear();
  jar.get.mockClear();
  expect(await getSessionUser()).toBeNull();
  // the session cookie was actually read, so a cookie-access failure cannot masquerade as a JWT rejection
  expect(jar.get).toHaveBeenCalledWith(COOKIE);
  expect(findByIdSpy).not.toHaveBeenCalled();
}

/**
 * Rejected at the user stage: the token is cryptographically valid, the stored user was found
 * (the lookup resolved, it did not throw), and its stored session version differs from the token's.
 */
async function expectRejectedByStoredUser(token: string, user: User, storedVersion = user.sessionVersion) {
  present(token);
  // jwtVerify throws if the token is not cryptographically valid, so this also proves JWT validity.
  const { payload } = await jwtVerify(token, key());
  // The version getSessionUser compares: a missing or non-numeric sv counts as 1 (see auth.ts).
  const tokenVersion = typeof payload.sv === "number" ? payload.sv : 1;
  expect(tokenVersion).not.toBe(storedVersion);
  findByIdSpy.mockClear();
  expect(await getSessionUser()).toBeNull();
  expect(findByIdSpy).toHaveBeenCalledTimes(1);
  expect(findByIdSpy).toHaveBeenCalledWith(user.id);
  await expect(findByIdSpy.mock.results[0].value).resolves.toMatchObject({
    id: user.id,
    sessionVersion: storedVersion,
  });
}

describe("test environment isolation (canary)", () => {
  // Fails loudly if the global setup is ever dropped or changed, before any test could touch a
  // real database or the developer's ./data/db.json. Booleans only: values are never printed.
  it("runs with no DATABASE_URL, JSON storage and a temporary DATA_DIR", async () => {
    expect(process.env.DATABASE_URL === undefined).toBe(true);
    expect(process.env.STORAGE_BACKEND).toBe("json");
    expect(getStorageBackend()).toBe("json");

    const dir = process.env.DATA_DIR;
    expect(typeof dir).toBe("string");
    const dataDir = path.resolve(dir as string);
    expect(path.basename(dataDir).startsWith("launchrole-test-data-")).toBe(true);
    expect(realpathSync(path.dirname(dataDir))).toBe(realpathSync(tmpdir()));

    const cwd = path.resolve(process.cwd());
    expect(dataDir).not.toBe(path.join(cwd, "data"));
    expect(dataDir.startsWith(cwd + path.sep)).toBe(false);
  });

  it("writes users to the temporary directory (store.ts picked up DATA_DIR)", async () => {
    const user = await makeUser();
    const file = path.join(process.env.DATA_DIR as string, "db.json");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8").includes(user.email)).toBe(true);
  });
});

describe("session cookie attributes (createSession)", () => {
  it("sets exactly one cookie named pathly_session with a JWT value", async () => {
    await createSession("u-1", 1);
    expect(jar.set).toHaveBeenCalledTimes(1);
    const [name, value] = jar.set.mock.calls[0];
    expect(name).toBe(COOKIE);
    expect(value).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it("is HttpOnly, SameSite=Lax, Path=/, host-only (no Domain), Max-Age 30 days", async () => {
    await createSession("u-1", 1);
    const options = jar.set.mock.calls[0][2];
    // toEqual (exact keys): any added Domain/Expires or changed flag fails this test.
    expect(options).toEqual({
      httpOnly: true,
      sameSite: "lax",
      secure: false, // NODE_ENV is "test" here; see the production case below
      path: "/",
      maxAge: THIRTY_DAYS_SEC,
    });
    expect(options).not.toHaveProperty("domain");
  });

  it("is Secure when NODE_ENV is production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_SECRET", "k3Jx9vQ2mZpL7wRtYb4NhD8sFa1CeUg6oXiVq0TzMjA5BnW");
    await createSession("u-1", 1);
    expect(jar.set.mock.calls[0][2]).toMatchObject({ secure: true, httpOnly: true, sameSite: "lax" });
  });

  it("is not Secure outside production (local http development)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    await createSession("u-1", 1);
    expect(jar.set.mock.calls[0][2]).toMatchObject({ secure: false });
  });

  it("signs an HS256 JWT carrying sub, sv, iat and exp, verifiable with the auth secret", async () => {
    await createSession("user-abc", 7);
    const token = lastToken();
    expect(decodePart(token.split(".")[0])).toEqual({ alg: "HS256" });
    const { payload } = await jwtVerify(token, key());
    expect(payload.sub).toBe("user-abc");
    expect(payload.sv).toBe(7);
    expect(typeof payload.iat).toBe("number");
    expect(typeof payload.exp).toBe("number");
  });

  it("keeps the JWT lifetime equal to the cookie Max-Age (both 30 days)", async () => {
    await createSession("u-1", 1);
    const { payload } = await jwtVerify(lastToken(), key());
    const maxAge = (jar.set.mock.calls[0][2] as { maxAge: number }).maxAge;
    expect((payload.exp as number) - (payload.iat as number)).toBe(maxAge);
    expect(maxAge).toBe(THIRTY_DAYS_SEC);
  });

  it("does not put the password hash, email or secret in the token payload", async () => {
    await createSession("u-1", 1);
    const payload = decodePart(lastToken().split(".")[1]);
    expect(Object.keys(payload).sort()).toEqual(["exp", "iat", "sub", "sv"]);
  });
});

describe("getSessionUser: accepting a valid session", () => {
  it("round-trips: a session created for a user resolves to that user", async () => {
    const user = await makeUser();
    await createSession(user.id, user.sessionVersion);
    const got = await getSessionUser();
    expect(got?.id).toBe(user.id);
  });

  it("returns null when there is no cookie, without consulting the repository", async () => {
    findByIdSpy.mockClear();
    expect(await getSessionUser()).toBeNull();
    expect(jar.get).toHaveBeenCalledWith(COOKIE);
    expect(findByIdSpy).not.toHaveBeenCalled();
  });

  it("control: a hand-built token for a real user is accepted (so rejection tests are not vacuous)", async () => {
    const user = await makeUser();
    present(await signToken({ sub: user.id, sv: user.sessionVersion }));
    expect((await getSessionUser())?.id).toBe(user.id);
  });
});

describe("getSessionUser: expiry", () => {
  it("accepts a session just before 30 days and rejects it just after", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    const user = await makeUser();
    await createSession(user.id, user.sessionVersion);

    vi.setSystemTime(new Date(Date.parse("2026-03-01T00:00:00Z") + (THIRTY_DAYS_SEC - 60) * 1000));
    expect((await getSessionUser())?.id).toBe(user.id);

    vi.setSystemTime(new Date(Date.parse("2026-03-01T00:00:00Z") + (THIRTY_DAYS_SEC + 60) * 1000));
    // same token, rejected specifically because jose reports it expired (not for any other reason)
    await expectRejectedByJose(lastToken(), errors.JWTExpired);
  });

  it("rejects a correctly signed token whose exp is in the past", async () => {
    const user = await makeUser();
    const iat = nowSec() - 3 * 24 * 3600;
    await expectRejectedByJose(
      await signToken({ sub: user.id, sv: user.sessionVersion }, { iat, exp: nowSec() - 60 }),
      errors.JWTExpired,
    );
  });

  // Audit P3-1: jose checks exp only when it is present, so getSessionUser requires the claim
  // (requiredClaims: ["exp"]). A correctly signed token without exp must not be a never-expiring session.
  it("rejects a correctly signed token that has no exp claim, before any repository lookup", async () => {
    const user = await makeUser();
    const token = await new SignJWT({ sub: user.id, sv: user.sessionVersion })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .sign(key()); // deliberately no setExpirationTime
    expect(Object.keys(decodePart(token.split(".")[1])).sort()).toEqual(["iat", "sub", "sv"]);

    // control: without the requirement jose accepts this token, so only the exp rule rejects it
    await expect(jwtVerify(token, key())).resolves.toBeDefined();
    const failure = await jwtVerify(token, key(), { requiredClaims: ["exp"] }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(errors.JWTClaimValidationFailed);
    expect((failure as InstanceType<typeof errors.JWTClaimValidationFailed>).claim).toBe("exp");

    present(token);
    findByIdSpy.mockClear();
    jar.get.mockClear();
    expect(await getSessionUser()).toBeNull();
    expect(jar.get).toHaveBeenCalledWith(COOKIE);
    expect(findByIdSpy).not.toHaveBeenCalled();
  });
});

describe("getSessionUser: invalid and tampered tokens", () => {
  it.each([
    ["random text", "not-a-jwt"],
    ["two segments only", "aaa.bbb"],
    ["four segments", "a.b.c.d"],
  ])("rejects %s at the JWT parser", async (_label, value) => {
    await expectRejectedByJose(value);
  });

  it("treats an empty cookie value as no session (never reaches JWT verification or the repository)", async () => {
    present("");
    findByIdSpy.mockClear();
    expect(await getSessionUser()).toBeNull();
    expect(jar.get).toHaveBeenCalledWith(COOKIE);
    expect(findByIdSpy).not.toHaveBeenCalled();
  });

  it("rejects a token signed with a different secret", async () => {
    const user = await makeUser();
    await expectRejectedByJose(
      await signToken({ sub: user.id, sv: user.sessionVersion }, { secret: "a-completely-different-secret-value-123" }),
      errors.JWSSignatureVerificationFailed,
    );
  });

  it("rejects a token whose signature was altered", async () => {
    const user = await makeUser();
    const [h, p, s] = (await signToken({ sub: user.id, sv: user.sessionVersion })).split(".");
    // Change the FIRST signature character (the last one carries unused padding bits).
    const flipped = (s[0] === "A" ? "B" : "A") + s.slice(1);
    await expectRejectedByJose(`${h}.${p}.${flipped}`, errors.JWSSignatureVerificationFailed);
  });

  it("rejects a token whose payload was edited to another user (signature kept)", async () => {
    const victim = await makeUser();
    const attacker = await makeUser();
    const [h, p, s] = (await signToken({ sub: attacker.id, sv: attacker.sessionVersion })).split(".");
    const forged = b64({ ...decodePart(p), sub: victim.id, sv: victim.sessionVersion });
    await expectRejectedByJose(`${h}.${forged}.${s}`, errors.JWSSignatureVerificationFailed);
  });

  it("rejects a token whose sv claim was edited upwards (signature kept)", async () => {
    const user = await makeUser();
    const [h, p, s] = (await signToken({ sub: user.id, sv: user.sessionVersion })).split(".");
    await expectRejectedByJose(
      `${h}.${b64({ ...decodePart(p), sv: user.sessionVersion + 1 })}.${s}`,
      errors.JWSSignatureVerificationFailed,
    );
  });

  it("rejects an unsigned token (alg=none) even with valid claims", async () => {
    const user = await makeUser();
    const iat = nowSec();
    const unsigned = `${b64({ alg: "none", typ: "JWT" })}.${b64({
      sub: user.id,
      sv: user.sessionVersion,
      iat,
      exp: iat + THIRTY_DAYS_SEC,
    })}.`;
    await expectRejectedByJose(unsigned);
  });

  it("rejects a validly signed token that has no subject (before any repository lookup)", async () => {
    const token = await signToken({ sv: 1 });
    present(token);
    expect(await joseFailure(token)).toBeUndefined(); // the token itself is valid
    findByIdSpy.mockClear();
    expect(await getSessionUser()).toBeNull();
    expect(findByIdSpy).not.toHaveBeenCalled();
  });

  it("rejects a validly signed token for a user that does not exist (deleted account)", async () => {
    const missingId = "00000000-0000-4000-8000-ffffffffffff";
    const token = await signToken({ sub: missingId, sv: 1 });
    present(token);
    expect(await joseFailure(token)).toBeUndefined();
    findByIdSpy.mockClear();
    expect(await getSessionUser()).toBeNull();
    expect(findByIdSpy).toHaveBeenCalledWith(missingId);
    // the lookup completed and found nothing (it did not throw)
    await expect(findByIdSpy.mock.results[0].value).resolves.toBeNull();
  });
});

describe("getSessionUser: session-version check", () => {
  it("rejects an older session version", async () => {
    const user = await makeUser({ sessionVersion: 5 });
    await expectRejectedByStoredUser(await signToken({ sub: user.id, sv: 4 }), user);
  });

  it("rejects a newer session version", async () => {
    const user = await makeUser({ sessionVersion: 5 });
    await expectRejectedByStoredUser(await signToken({ sub: user.id, sv: 6 }), user);
  });

  it("accepts the matching session version", async () => {
    const user = await makeUser({ sessionVersion: 5 });
    present(await signToken({ sub: user.id, sv: 5 }));
    expect((await getSessionUser())?.id).toBe(user.id);
  });

  it("rejects a token without an sv claim when the user's version is not 1", async () => {
    const user = await makeUser({ sessionVersion: 2 });
    await expectRejectedByStoredUser(await signToken({ sub: user.id }), user);
  });

  it("rejects a non-numeric sv claim when the user's version is not 1", async () => {
    const user = await makeUser({ sessionVersion: 3 });
    await expectRejectedByStoredUser(await signToken({ sub: user.id, sv: "3" }), user);
  });
});

describe("logout cookie deletion", () => {
  it("destroySession deletes the pathly_session cookie by name", async () => {
    const user = await makeUser();
    await createSession(user.id, user.sessionVersion);
    expect(jar.store.has(COOKIE)).toBe(true);

    await destroySession();
    expect(jar.delete).toHaveBeenCalledTimes(1);
    expect(jar.delete).toHaveBeenCalledWith(COOKIE);
    expect(jar.store.has(COOKIE)).toBe(false);
    expect(await getSessionUser()).toBeNull();
  });

  it("POST /api/auth/logout returns ok and deletes the cookie", async () => {
    const user = await makeUser();
    await createSession(user.id, user.sessionVersion);
    const res = await logoutPOST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(jar.delete).toHaveBeenCalledWith(COOKIE);
    expect(jar.store.has(COOKIE)).toBe(false);
  });

  it("logout without a session is harmless", async () => {
    const res = await logoutPOST();
    expect(res.status).toBe(200);
    expect(jar.store.has(COOKIE)).toBe(false);
  });

  // The jar mock above only removes a Map key, so it cannot show that a browser would drop the
  // cookie. This test runs Next's REAL ResponseCookies (the class behind cookies() in a route
  // handler; next 16.4.5 -> @edge-runtime/cookies 6.0.0) with the exact options createSession used.
  // delete(name) is implemented as set({ name, value: "", expires: new Date(0) }) with Path
  // defaulting to "/", so the deletion Set-Cookie has the same name, Path=/ and (absence of) Domain
  // as the original. Not covered: the browser's own matching, and the real cookies() request
  // scope, which needs a running Next server.
  it("real Next ResponseCookies.delete emits an expired Set-Cookie matching the Path=/ session cookie", async () => {
    await createSession("u-1", 1);
    const options = jar.set.mock.calls[0][2];
    const headers = new Headers();
    const responseCookies = new ResponseCookies(headers);

    responseCookies.set(COOKIE, lastToken(), options as never);
    const created = headers.getSetCookie();
    expect(created).toHaveLength(1);
    expect(created[0].startsWith(`${COOKIE}=`)).toBe(true);
    expect(created[0]).toContain("Path=/");
    expect(created[0]).not.toMatch(/Domain=/i);

    responseCookies.delete(COOKIE);
    const deleted = headers.getSetCookie();
    expect(deleted).toHaveLength(1); // replaces the same-named cookie, nothing else is emitted
    expect(deleted[0]).toBe(`${COOKIE}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
  });

});

describe("server-side logout revocation (logout route)", () => {
  const SIGN_OUT_FAILED = { error: "Could not sign out. Please try again." };

  const storedVersion = async (user: User) => (await userRepo.findById(user.id))!.sessionVersion;

  /** Logout with no valid session: 200, cookie deleted, no version bump, repo bump never called. */
  async function expectLogoutWithoutRevocation(user: User) {
    const before = await storedVersion(user);
    const bump = vi.spyOn(userRepo, "revokeSessionVersion");
    try {
      jar.delete.mockClear();
      const res = await logoutPOST();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(jar.delete).toHaveBeenCalledWith(COOKIE);
      expect(jar.store.has(COOKIE)).toBe(false);
      expect(bump).not.toHaveBeenCalled();
      expect(await storedVersion(user)).toBe(before);
    } finally {
      bump.mockRestore();
    }
  }

  it("A: signs out: deletes the cookie, bumps the stored version and rejects the old token", async () => {
    const user = await makeUser();
    await loginPOST(loginReq(user.email, PASSWORD));
    const token = lastToken();
    expect(await storedVersion(user)).toBe(user.sessionVersion + 1);
    jar.delete.mockClear();

    const res = await logoutPOST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(jar.delete).toHaveBeenCalledWith(COOKIE);
    expect(jar.store.has(COOKIE)).toBe(false);
    expect(await storedVersion(user)).toBe(user.sessionVersion + 2);

    // the captured token is dead even if a client replays it
    await expectRejectedByStoredUser(token, user, user.sessionVersion + 2);
  });

  it("B: signs out everywhere: a second valid token for the same user is rejected too", async () => {
    const user = await makeUser();
    const v = user.sessionVersion;
    await createSession(user.id, v);
    const tokenA = lastToken();
    const tokenB = await signToken({ sub: user.id, sv: v }, { iat: nowSec() - 3600 });
    present(tokenB);
    expect((await getSessionUser())?.id).toBe(user.id); // both valid before logout
    present(tokenA);
    expect((await getSessionUser())?.id).toBe(user.id);

    expect((await logoutPOST()).status).toBe(200); // logout using tokenA only

    await expectRejectedByStoredUser(tokenA, user, v + 1);
    await expectRejectedByStoredUser(tokenB, user, v + 1);
  });

  it("C: logout without a cookie returns 200 and does not bump any version", async () => {
    const user = await makeUser();
    await expectLogoutWithoutRevocation(user);
  });

  it("D1: an invalid token returns 200, deletes the cookie and bumps nothing", async () => {
    const user = await makeUser();
    present("not-a-jwt");
    await expectLogoutWithoutRevocation(user);
  });

  it("D2: an expired token returns 200, deletes the cookie and bumps nothing", async () => {
    const user = await makeUser();
    const iat = nowSec() - 3 * 24 * 3600;
    present(await signToken({ sub: user.id, sv: user.sessionVersion }, { iat, exp: nowSec() - 60 }));
    await expectLogoutWithoutRevocation(user);
  });

  it("D3: a stale token cannot sign out the newer session", async () => {
    const user = await makeUser({ sessionVersion: 5 });
    const staleToken = await signToken({ sub: user.id, sv: 4 });
    const currentToken = await signToken({ sub: user.id, sv: 5 });

    present(staleToken);
    await expectLogoutWithoutRevocation(user);

    present(currentToken); // the newer session is still valid
    expect((await getSessionUser())?.id).toBe(user.id);
  });

  describe("a failed session lookup is not mistaken for 'no session'", () => {
    it("H: a findById failure at logout returns 503, keeps the cookie, bumps nothing and leaves the token valid", async () => {
      const user = await makeUser();
      await loginPOST(loginReq(user.email, PASSWORD));
      const token = lastToken();
      const before = await storedVersion(user);
      jar.delete.mockClear();

      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const bump = vi.spyOn(userRepo, "revokeSessionVersion");
      findByIdSpy.mockRejectedValueOnce(new Error("connection refused to db-host.internal:5432"));
      try {
        const res = await logoutPOST();
        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body).toEqual(SIGN_OUT_FAILED);
        expect(JSON.stringify(body)).not.toContain("db-host");
        expect(bump).not.toHaveBeenCalled();
      } finally {
        bump.mockRestore();
        log.mockRestore();
      }
      expect(jar.delete).not.toHaveBeenCalled();
      expect(jar.store.get(COOKIE)).toBe(token);
      expect(await storedVersion(user)).toBe(before);
      // the one-shot failure is consumed: the very same token is still a valid session
      expect((await getSessionUser())?.id).toBe(user.id);
    });

    it("I: a findById failure through getSessionUser still returns null and does not throw", async () => {
      const user = await makeUser();
      present(await signToken({ sub: user.id, sv: user.sessionVersion }));
      findByIdSpy.mockRejectedValueOnce(new Error("db down"));
      await expect(getSessionUser()).resolves.toBeNull();
      expect(findByIdSpy).toHaveBeenCalledTimes(1);
    });

    // A frozen user object with no sessionVersion makes the real ensureUserDefaults throw a
    // TypeError (it assigns the default), without mocking the access module.
    const frozenUserWithoutVersion = (user: User) =>
      Object.freeze({ ...user, sessionVersion: undefined }) as unknown as User;

    it("K1: an ensureUserDefaults error through getSessionUser still returns null and does not throw", async () => {
      const user = await makeUser();
      present(await signToken({ sub: user.id, sv: user.sessionVersion }));
      findByIdSpy.mockResolvedValueOnce(frozenUserWithoutVersion(user));
      await expect(getSessionUser()).resolves.toBeNull();
      expect(findByIdSpy).toHaveBeenCalledTimes(1);
    });

    it("K2: an ensureUserDefaults error at logout is a lookup failure: 503, cookie kept, no bump", async () => {
      const user = await makeUser();
      const token = await signToken({ sub: user.id, sv: user.sessionVersion });
      present(token);
      const before = await storedVersion(user);
      jar.delete.mockClear();

      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const bump = vi.spyOn(userRepo, "revokeSessionVersion");
      findByIdSpy.mockResolvedValueOnce(frozenUserWithoutVersion(user));
      try {
        const res = await logoutPOST();
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual(SIGN_OUT_FAILED);
        expect(bump).not.toHaveBeenCalled();
      } finally {
        bump.mockRestore();
        log.mockRestore();
      }
      expect(jar.delete).not.toHaveBeenCalled();
      expect(jar.store.get(COOKIE)).toBe(token);
      expect(await storedVersion(user)).toBe(before);
      expect((await getSessionUser())?.id).toBe(user.id); // the token itself was never invalidated
    });

    it("J: logout does not run the monthly usage reset, so its failure cannot be misread as a lookup failure", async () => {
      // stored usage month differs from the current one, so getSessionUser WOULD reset it
      const user = await makeUser({ usage: { resumeAnalyses: 0, mockInterviews: 0, monthKey: "2000-01" } });
      await loginPOST(loginReq(user.email, PASSWORD));
      const token = lastToken();
      const reset = vi.spyOn(userRepo, "resetMonthlyUsage").mockRejectedValue(new Error("reset failed"));
      try {
        const res = await logoutPOST();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(reset).not.toHaveBeenCalled();
        expect(jar.store.has(COOKIE)).toBe(false);
        expect(await storedVersion(user)).toBe(user.sessionVersion + 2);

        // control: through getSessionUser the same failing reset is swallowed to null (and is invoked)
        present(token);
        await expectRejectedByStoredUser(token, user, user.sessionVersion + 2); // old token is dead anyway
        reset.mockClear();
        const user2 = await makeUser({ usage: { resumeAnalyses: 0, mockInterviews: 0, monthKey: "2000-01" } });
        present(await signToken({ sub: user2.id, sv: user2.sessionVersion }));
        await expect(getSessionUser()).resolves.toBeNull();
        expect(reset).toHaveBeenCalledTimes(1);
      } finally {
        reset.mockRestore();
      }
    });
  });

  describe("fail closed when revocation fails", () => {
    it("E: a database error returns 503, keeps the cookie and leaves the session valid", async () => {
      const user = await makeUser();
      await loginPOST(loginReq(user.email, PASSWORD));
      const token = lastToken();
      const before = await storedVersion(user);
      jar.delete.mockClear();

      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const bump = vi.spyOn(userRepo, "revokeSessionVersion").mockRejectedValueOnce(
        new Error("connection refused to db-host.internal:5432"),
      );
      try {
        const res = await logoutPOST();
        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body).toEqual(SIGN_OUT_FAILED);
        expect(JSON.stringify(body)).not.toContain("db-host"); // no internal detail in the response
        expect(bump).toHaveBeenCalledTimes(1);
      } finally {
        bump.mockRestore();
        log.mockRestore();
      }
      expect(jar.delete).not.toHaveBeenCalled();
      expect(jar.store.get(COOKIE)).toBe(token);
      expect(await storedVersion(user)).toBe(before);
      expect((await getSessionUser())?.id).toBe(user.id); // original token remains valid
    });

    it("F: revokeSessionVersion returning null is treated as the same failure", async () => {
      const user = await makeUser();
      await loginPOST(loginReq(user.email, PASSWORD));
      const token = lastToken();
      const before = await storedVersion(user);
      jar.delete.mockClear();

      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const bump = vi.spyOn(userRepo, "revokeSessionVersion").mockResolvedValueOnce(null);
      try {
        const res = await logoutPOST();
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual(SIGN_OUT_FAILED);
        expect(bump).toHaveBeenCalledTimes(1);
      } finally {
        bump.mockRestore();
        log.mockRestore();
      }
      expect(jar.delete).not.toHaveBeenCalled();
      expect(jar.store.get(COOKIE)).toBe(token);
      expect(await storedVersion(user)).toBe(before);
      expect((await getSessionUser())?.id).toBe(user.id);
    });
  });

  it("a concurrent login wins over an in-flight logout revocation", async () => {
    const user = await makeUser();
    await loginPOST(loginReq(user.email, PASSWORD));

    const oldToken = lastToken();
    const before = await storedVersion(user);
    jar.delete.mockClear();

    const actualRevoke = userRepo.revokeSessionVersion.bind(userRepo);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const revoke = vi.spyOn(userRepo, "revokeSessionVersion").mockImplementationOnce(
      async (id, expectedVersion) => {
        // Simulate a concurrent successful login after logout read the old version.
        const concurrentUser = await userRepo.bumpSessionVersion(id);
        if (!concurrentUser) throw new Error("Concurrent login failed");

        await createSession(concurrentUser.id, concurrentUser.sessionVersion);

        // The old logout version must no longer match.
        return actualRevoke(id, expectedVersion);
      },
    );

    try {
      const res = await logoutPOST();

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual(SIGN_OUT_FAILED);
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith(user.id, before);
    } finally {
      revoke.mockRestore();
      log.mockRestore();
    }

    const concurrentToken = lastToken();

    expect(jar.delete).not.toHaveBeenCalled();
    expect(concurrentToken).toBeTruthy();
    expect(concurrentToken).not.toBe(oldToken);
    expect(jar.store.get(COOKIE)).toBe(concurrentToken);

    expect(await storedVersion(user)).toBe(before + 1);
    expect((await getSessionUser())?.id).toBe(user.id);
    await expectRejectedByStoredUser(oldToken, user, before + 1);
  });
  it("G: a fresh login after logout creates a new valid session", async () => {
    const user = await makeUser();
    await loginPOST(loginReq(user.email, PASSWORD));
    const oldToken = lastToken();
    expect((await logoutPOST()).status).toBe(200);
    expect(jar.store.has(COOKIE)).toBe(false);

    const res = await loginPOST(loginReq(user.email, PASSWORD));
    expect(res.status).toBe(200);
    const newToken = lastToken();
    expect(newToken).not.toBe(oldToken);
    expect((await getSessionUser())?.id).toBe(user.id);
    expect(await storedVersion(user)).toBe(user.sessionVersion + 3); // login, logout, login
    await expectRejectedByStoredUser(oldToken, user, user.sessionVersion + 3);
  });
});

describe("session invalidation after re-login (login route)", () => {
  it("a successful login sets a fresh cookie and bumps the session version", async () => {
    const user = await makeUser();
    const res = await loginPOST(loginReq(user.email, PASSWORD));
    expect(res.status).toBe(200);
    expect(jar.set).toHaveBeenCalledTimes(1);
    expect((await userRepo.findById(user.id))?.sessionVersion).toBe(user.sessionVersion + 1);
    expect((await getSessionUser())?.id).toBe(user.id);
  });

  it("logging in again invalidates the previous session token", async () => {
    const user = await makeUser();
    await loginPOST(loginReq(user.email, PASSWORD));
    const firstToken = lastToken();
    expect((await getSessionUser())?.id).toBe(user.id);

    await loginPOST(loginReq(user.email, PASSWORD)); // second device
    const secondToken = lastToken();
    expect(secondToken).not.toBe(firstToken);

    // old session signed out: valid JWT, user found, stored version is now two logins ahead
    await expectRejectedByStoredUser(firstToken, user, user.sessionVersion + 2);

    present(secondToken);
    expect((await getSessionUser())?.id).toBe(user.id); // newest session works
  });

  it("a failed login (wrong password) sets no cookie and does not sign out the existing session", async () => {
    const user = await makeUser();
    await loginPOST(loginReq(user.email, PASSWORD));
    const token = lastToken();
    jar.set.mockClear();

    const res = await loginPOST(loginReq(user.email, "Wr0ng!Password"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid email or password" });
    expect(jar.set).not.toHaveBeenCalled();

    present(token);
    expect((await getSessionUser())?.id).toBe(user.id);
  });

  it("an unknown email sets no cookie and gets the same generic 401", async () => {
    const res = await loginPOST(loginReq("nobody-here@example.test", PASSWORD));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid email or password" });
    expect(jar.set).not.toHaveBeenCalled();
  });
});

describe("session invalidation after password reset (reset-password route)", () => {
  it("invalidates every existing session, and the new password then works", async () => {
    const user = await makeUser();
    await loginPOST(loginReq(user.email, PASSWORD));
    const oldToken = lastToken();
    expect((await getSessionUser())?.id).toBe(user.id);

    const resetToken = await issueResetToken(user);
    jar.set.mockClear();
    const res = await resetPOST(resetReq(resetToken, NEW_PASSWORD));
    expect(res.status).toBe(200);
    expect(jar.set).not.toHaveBeenCalled(); // reset must not itself create a session

    // login bumped the stored version to +1, and the reset to +2
    await expectRejectedByStoredUser(oldToken, user, user.sessionVersion + 2);

    // old password no longer works, new one does
    jar.store.clear();
    expect((await loginPOST(loginReq(user.email, PASSWORD))).status).toBe(401);
    expect((await loginPOST(loginReq(user.email, NEW_PASSWORD))).status).toBe(200);
    expect((await getSessionUser())?.id).toBe(user.id);
  });

  it("rejects two independently valid sessions after a reset, and accepts a new one at the new version", async () => {
    const user = await makeUser();
    const v = user.sessionVersion;

    // Two sessions for the same user and the same session version (e.g. two browsers whose tokens
    // were issued before the version moved). Different iat makes them distinct tokens.
    await createSession(user.id, v);
    const tokenA = lastToken();
    const tokenB = await signToken({ sub: user.id, sv: v }, { iat: nowSec() - 3600 });
    expect(tokenB).not.toBe(tokenA);

    present(tokenA);
    expect((await getSessionUser())?.id).toBe(user.id);
    present(tokenB);
    expect((await getSessionUser())?.id).toBe(user.id);

    const res = await resetPOST(resetReq(await issueResetToken(user), NEW_PASSWORD));
    expect(res.status).toBe(200);
    const stored = await userRepo.findById(user.id);
    expect(stored?.sessionVersion).toBe(v + 1);

    await expectRejectedByStoredUser(tokenA, user, v + 1);
    await expectRejectedByStoredUser(tokenB, user, v + 1);

    // a session issued at the updated version works, and does not resurrect the old ones
    jar.store.clear();
    await createSession(user.id, stored!.sessionVersion);
    const tokenC = lastToken();
    expect((await getSessionUser())?.id).toBe(user.id);
    await expectRejectedByStoredUser(tokenA, user, v + 1);
    await expectRejectedByStoredUser(tokenB, user, v + 1);
    present(tokenC);
    expect((await getSessionUser())?.id).toBe(user.id);
  });

  it("bumps the stored session version", async () => {
    const user = await makeUser();
    const before = (await userRepo.findById(user.id))!.sessionVersion;
    await resetPOST(resetReq(await issueResetToken(user), NEW_PASSWORD));
    expect((await userRepo.findById(user.id))!.sessionVersion).toBe(before + 1);
  });

  it("a reset token cannot be used twice", async () => {
    const user = await makeUser();
    const token = await issueResetToken(user);
    expect((await resetPOST(resetReq(token, NEW_PASSWORD))).status).toBe(200);
    const again = await resetPOST(resetReq(token, "An0ther!Passw0rd"));
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: "Invalid or used reset link." });
    // the second attempt must not have changed the password
    expect((await loginPOST(loginReq(user.email, NEW_PASSWORD))).status).toBe(200);
  });

  it("an expired reset token is rejected and leaves the existing session valid", async () => {
    const user = await makeUser();
    await loginPOST(loginReq(user.email, PASSWORD));
    const session = lastToken();
    const expired = await issueResetToken(user, -60_000);

    const res = await resetPOST(resetReq(expired, NEW_PASSWORD));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Reset link expired. Request a new one." });
    present(session);
    expect((await getSessionUser())?.id).toBe(user.id);
  });

  it("an unknown reset token is rejected and leaves the existing session valid", async () => {
    const user = await makeUser();
    await loginPOST(loginReq(user.email, PASSWORD));
    const session = lastToken();

    const res = await resetPOST(resetReq("f".repeat(64), NEW_PASSWORD));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid or used reset link." });
    present(session);
    expect((await getSessionUser())?.id).toBe(user.id);
  });

  it("a weak new password is rejected, the session stays valid and the token is kept", async () => {
    const user = await makeUser();
    await loginPOST(loginReq(user.email, PASSWORD));
    const session = lastToken();
    const token = await issueResetToken(user);

    const res = await resetPOST(resetReq(token, "weak"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Password does not meet requirements." });
    present(session);
    expect((await getSessionUser())?.id).toBe(user.id);
    // token still usable with a compliant password
    expect((await resetPOST(resetReq(token, NEW_PASSWORD))).status).toBe(200);
  });
});

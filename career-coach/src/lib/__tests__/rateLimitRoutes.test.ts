import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  getSessionUserStrict: vi.fn(),
  verifyPassword: vi.fn(),
  findByEmail: vi.fn(),
  emailExists: vi.fn(),
  create: vi.fn(),
  createToken: vi.fn(),
  findValidToken: vi.fn(),
  feedbackCreate: vi.fn(),
  unlockAccess: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getSessionUser: (...a: unknown[]) => h.getSessionUser(...a),
  getSessionUserStrict: (...a: unknown[]) => h.getSessionUserStrict(...a),
  SessionUnavailableError: class SessionUnavailableError extends Error {},
  verifyPassword: (...a: unknown[]) => h.verifyPassword(...a),
  hashPassword: async () => "hash",
  createSession: async () => undefined,
  monthKey: () => "2026-01",
  publicUser: (u: unknown) => u,
}));

vi.mock("@/lib/db", () => ({
  userRepo: {
    findByEmail: (...a: unknown[]) => h.findByEmail(...a),
    emailExists: (...a: unknown[]) => h.emailExists(...a),
    create: (...a: unknown[]) => h.create(...a),
    revokeSessionVersion: async () => null,
    bumpSessionVersion: async () => ({
      id: "u1",
      sessionVersion: 2,
      trialStartedAt: "",
    }),
    unlockAccess: (...a: unknown[]) => h.unlockAccess(...a),
  },
  passwordResetRepo: {
    createToken: (...a: unknown[]) => h.createToken(...a),
    findValidToken: (...a: unknown[]) => h.findValidToken(...a),
  },
  feedbackRepo: { create: (...a: unknown[]) => h.feedbackCreate(...a) },
}));

vi.mock("@/lib/email", () => ({
  appBaseUrl: () => "http://localhost:3000",
  sendEmail: (...a: unknown[]) => h.sendEmail(...a),
}));

const IP = "203.0.113.50";

const post = (body: unknown, ip = IP) =>
  new Request("http://x", {
    method: "POST",
    headers: { "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });

type Handler = (req: Request) => Promise<Response>;

const route = async (p: string) =>
  ((await import(p)) as { POST: Handler }).POST;

async function fire(
  handler: Handler,
  n: number,
  make: (i: number) => Request,
) {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    out.push((await handler(make(i))).status);
  }
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();

  h.getSessionUser.mockResolvedValue({ id: "u1" });
  h.getSessionUserStrict.mockResolvedValue({ id: "u1" });

  h.verifyPassword.mockResolvedValue(false);
  h.findByEmail.mockResolvedValue(null);
  h.emailExists.mockResolvedValue(true);
  h.findValidToken.mockResolvedValue(null);
  h.feedbackCreate.mockImplementation(async (e: object) => e);
  h.unlockAccess.mockResolvedValue(null);
  h.sendEmail.mockResolvedValue({ ok: true });
  h.createToken.mockImplementation(async (r: object) => r);
});

describe("login", () => {
  const login = (email = "a@example.test") =>
    post({ email, password: "wrong" });

  it("returns 429 with Retry-After after 5 attempts for the same IP+email", async () => {
    const POST = await route("@/app/api/auth/login/route");
    const codes = await fire(POST, 6, () => login());

    expect(codes).toEqual([401, 401, 401, 401, 401, 429]);

    const res = await POST(login());
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect((await res.json()).code).toBe("RATE_LIMITED");
  });

  it("does not block a different email from the same IP", async () => {
    const POST = await route("@/app/api/auth/login/route");
    await fire(POST, 6, () => login("a@example.test"));

    expect((await POST(login("b@example.test"))).status).toBe(401);
  });

  it("applies a per-IP cap of 60 across emails", async () => {
    const POST = await route("@/app/api/auth/login/route");
    const codes = await fire(POST, 61, (i) =>
      login(`user${i}@example.test`),
    );

    expect(codes.slice(0, 60).every((c) => c === 401)).toBe(true);
    expect(codes[60]).toBe(429);
  });

  it("does not consume the quota before validating the body", async () => {
    const POST = await route("@/app/api/auth/login/route");
    expect((await POST(post({ email: "not-an-email" }))).status).toBe(401);
  });
});

describe("signup", () => {
  const signup = (i: number) =>
    post({
      name: "Test User",
      email: `s${i}@example.test`,
      password: "Passw0rd!x",
    });

  it("returns 429 after 20 signups per IP per hour", async () => {
    const POST = await route("@/app/api/auth/signup/route");
    const codes = await fire(POST, 21, signup);

    expect(codes.slice(0, 20).every((c) => c === 409)).toBe(true);
    expect(codes[20]).toBe(429);
  });

  it("limits per IP, not globally", async () => {
    const POST = await route("@/app/api/auth/signup/route");
    await fire(POST, 21, signup);

    expect(
      (
        await POST(
          post(
            {
              name: "X Y",
              email: "z@example.test",
              password: "Passw0rd!x",
            },
            "198.51.100.1",
          ),
        )
      ).status,
    ).toBe(409);
  });
});

describe("forgot-password", () => {
  const forgot = (email = "a@example.test", ip = IP) => post({ email }, ip);

  const GENERIC = {
    ok: true,
    message: "If that email is registered, a reset link has been sent.",
  };

  it("after 3 requests per email returns the generic 200 without sending more email", async () => {
    h.findByEmail.mockResolvedValue({
      id: "u1",
      email: "a@example.test",
    });

    const POST = await route("@/app/api/auth/forgot-password/route");
    const codes = await fire(POST, 5, () => forgot());

    expect(codes).toEqual([200, 200, 200, 200, 200]);
    expect(h.sendEmail).toHaveBeenCalledTimes(3);

    const res = await POST(forgot());
    expect(await res.json()).toEqual(GENERIC);
  });

  it("per-email limiting answers identically for unknown emails (no enumeration)", async () => {
    h.findByEmail.mockResolvedValue(null);

    const POST = await route("@/app/api/auth/forgot-password/route");
    await fire(POST, 3, () => forgot("ghost@example.test"));

    const res = await POST(forgot("ghost@example.test"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(GENERIC);
  });

  it("returns 429 after 15 requests per IP per hour", async () => {
    const POST = await route("@/app/api/auth/forgot-password/route");
    const codes = await fire(POST, 16, (i) =>
      forgot(`u${i}@example.test`),
    );

    expect(codes.slice(0, 15).every((c) => c === 200)).toBe(true);
    expect(codes[15]).toBe(429);
  });
});

describe("reset-password", () => {
  it("returns 429 after 10 attempts per IP per hour", async () => {
    const POST = await route("@/app/api/auth/reset-password/route");
    const codes = await fire(POST, 11, () =>
      post({ token: "abc", password: "Passw0rd!x" }),
    );

    expect(codes.slice(0, 10).every((c) => c === 400)).toBe(true);
    expect(codes[10]).toBe(429);
  });
});

describe("unlock", () => {
  const unlock = (ip = IP) =>
    post({ method: "invite", inviteCode: "WRONG-CODE" }, ip);

  it("returns 429 after 5 attempts per user, and never reaches the code check", async () => {
    vi.stubEnv("INVITE_CODES", "REAL-CODE-1234");

    const POST = await route("@/app/api/access/unlock/route");
    const codes = await fire(POST, 6, () => unlock());

    expect(codes).toEqual([400, 400, 400, 400, 400, 429]);
    expect(h.unlockAccess).not.toHaveBeenCalled();

    vi.unstubAllEnvs();
  });

  it("still returns 401 (not 429) when logged out", async () => {
    h.getSessionUserStrict.mockResolvedValue(null);

    const POST = await route("@/app/api/access/unlock/route");
    const codes = await fire(POST, 8, () => unlock());

    expect(codes.every((c) => c === 401)).toBe(true);
  });
});

describe("feedback", () => {
  const fb = () =>
    post({
      name: "Test User",
      email: "a@example.test",
      section: "resume",
      type: "remark",
      message: "Some feedback here",
      rating: 4,
    });

  it("returns 429 after 5 submissions per user per hour", async () => {
    const POST = await route("@/app/api/feedback/route");
    const codes = await fire(POST, 6, fb);

    expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
    expect(h.feedbackCreate).toHaveBeenCalledTimes(5);
  });

  it("limits anonymous submissions by IP", async () => {
    h.getSessionUser.mockResolvedValue(null);

    const POST = await route("@/app/api/feedback/route");
    const codes = await fire(POST, 6, fb);

    expect(codes[5]).toBe(429);
  });
});

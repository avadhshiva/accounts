import bcrypt from "bcryptjs";
import { SignJWT, errors, jwtVerify, type JWTPayload } from "jose";
import { cookies } from "next/headers";
import { ensureUserDefaults } from "./access";
import { getAuthSecret } from "./authSecret";
import { userRepo } from "./db";
import { Plan, User } from "./types";

const COOKIE = "pathly_session";

function secretKey() {
  return new TextEncoder().encode(getAuthSecret());
}

export function monthKey(d = new Date()) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export async function createSession(userId: string, sessionVersion: number) {
  const token = await new SignJWT({ sub: userId, sv: sessionVersion })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("30d")
    .sign(secretKey());

  const jar = await cookies();
  jar.set(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
}

/** Thrown by destroySession when server-side revocation did not happen (the cookie is kept). */
export class SessionRevocationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SessionRevocationError";
  }
}

/**
 * Logout = sign out everywhere. A verified session bumps the user's sessionVersion, which
 * invalidates this token and every other token for the account, and only then deletes the cookie.
 * Fails closed: if the bump throws or finds no user, SessionRevocationError is thrown and the cookie
 * is left in place so the user can retry. With no valid session (missing, invalid, expired or stale
 * token) the cookie is just deleted and the version is NOT bumped, so a stale token cannot sign out
 * a newer session. The user is identified only through lookupSession() (verified token plus a
 * matching stored user and session version), never from the raw cookie.
 * Unexpected lookup failures (repository or AUTH_SECRET errors) are NOT treated as "no session":
 * they also throw SessionRevocationError, so a database outage cannot silently skip revocation.
 */
export async function destroySession() {
  const session = await lookupSession();
  if (session.status === "error") {
    throw new SessionRevocationError("Session lookup failed", { cause: session.cause });
  }
  if (session.status === "valid") {
    let revoked: User | null;
    try {
      revoked = await userRepo.revokeSessionVersion(
        session.user.id,
        session.user.sessionVersion,
      );
    } catch (cause) {
      throw new SessionRevocationError("Session revocation failed", { cause });
    }
    if (!revoked) {
      throw new SessionRevocationError(
        "Session revocation failed: session changed or user not found",
      );
    }
  }
  const jar = await cookies();
  jar.delete(COOKIE);
}

type SessionLookup =
  | { status: "none" } // no cookie, or a missing / invalid / expired / tampered / stale session
  | { status: "valid"; user: User }
  | { status: "error"; cause: unknown }; // unexpected failure: repository or AUTH_SECRET problem

/**
 * Verifies the session cookie and loads its user, without side effects. Separates "this is not a
 * valid session" from "the lookup itself failed". Cookie access is deliberately outside any catch,
 * so cookie errors propagate exactly as before.
 */
async function lookupSession(): Promise<SessionLookup> {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (!token) return { status: "none" };

  let payload: JWTPayload;
  try {
    // jose checks exp only when present; requiring it rejects a signed token that never expires.
    ({ payload } = await jwtVerify(token, secretKey(), { requiredClaims: ["exp"] }));
  } catch (cause) {
    // jose errors describe a bad token; anything else (e.g. AUTH_SECRET) is an unexpected failure.
    return cause instanceof errors.JOSEError ? { status: "none" } : { status: "error", cause };
  }

  const userId = payload.sub;
  if (!userId) return { status: "none" };

  let user: User | null;
  try {
    user = await userRepo.findById(userId);
    if (user) user = ensureUserDefaults(user);
  } catch (cause) {
    // an unexpected failure while loading or normalising the user is not an invalid session
    return { status: "error", cause };
  }
  if (!user) return { status: "none" };

  const tokenSv = typeof payload.sv === "number" ? payload.sv : 1;
  if (tokenSv !== user.sessionVersion) return { status: "none" };

  return { status: "valid", user };
}

/** The signed-in user, or null for any missing/invalid session or lookup failure (callers rely on this). */
export class SessionUnavailableError extends Error {
  constructor() {
    super("Session service temporarily unavailable");
    this.name = "SessionUnavailableError";
  }
}

export async function getSessionUserStrict(): Promise<User | null> {
  let session: Awaited<ReturnType<typeof lookupSession>>;

  try {
    session = await lookupSession();
  } catch {
    throw new SessionUnavailableError();
  }

  if (session.status === "none") return null;
  if (session.status === "error") throw new SessionUnavailableError();

  try {
    let user = session.user;
    const mk = monthKey();

    if (user.usage.monthKey !== mk) {
      user = await userRepo.resetMonthlyUsage(user.id, mk);
    }

    return user;
  } catch {
    throw new SessionUnavailableError();
  }
}

/** Legacy accessor retained for existing pages and components. */
export async function getSessionUser(): Promise<User | null> {
  try {
    return await getSessionUserStrict();
  } catch {
    return null;
  }
}
export function publicUser(user: User) {
  const u = ensureUserDefaults(user);
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    plan: u.plan as Plan,
    access: u.access,
    trialStartedAt: u.trialStartedAt,
    paidAt: u.paidAt || null,
    college: u.college || "",
    targetRole: u.targetRole || "",
    usage: u.usage,
    createdAt: u.createdAt,
  };
}

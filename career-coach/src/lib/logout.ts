/** Shared, client-safe logout helpers (no server-only imports). */

export const LOGOUT_FAILED_MESSAGE = "We couldn't sign you out. You're still signed in. Please try again.";

export type LogoutResult = { ok: true } | { ok: false; message: string };

/**
 * Client path: POST /api/auth/logout. Only a 2xx response counts as signed out; any other status or
 * a network error is a failure. The server response body is never shown to the user.
 */
export async function requestLogout(fetchFn: typeof fetch = fetch): Promise<LogoutResult> {
  try {
    const res = await fetchFn("/api/auth/logout", { method: "POST" });
    return res.ok ? { ok: true } : { ok: false, message: LOGOUT_FAILED_MESSAGE };
  } catch {
    return { ok: false, message: LOGOUT_FAILED_MESSAGE };
  }
}

/**
 * Server-action path: runs the revocation and never throws. The caller redirects only on ok, so a
 * failed revocation (cookie retained) is never presented as a successful sign-out.
 */
export async function runLogout(destroy: () => Promise<void>): Promise<LogoutResult> {
  try {
    await destroy();
    return { ok: true };
  } catch (e) {
    console.error("[auth] logout revocation failed:", e instanceof Error ? e.message : "unknown error");
    return { ok: false, message: LOGOUT_FAILED_MESSAGE };
  }
}

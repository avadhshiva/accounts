import { NextResponse } from "next/server";
import { destroySession } from "@/lib/auth";

export async function POST() {
  try {
    await destroySession();
    return NextResponse.json({ ok: true });
  } catch (e) {
    // Revocation failed: the session cookie was NOT deleted, so the user can retry.
    // The response stays generic; only the message goes to the server log.
    console.error("[auth] logout revocation failed:", e instanceof Error ? e.message : "unknown error");
    return NextResponse.json({ error: "Could not sign out. Please try again." }, { status: 503 });
  }
}

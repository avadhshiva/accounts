import { NextResponse } from "next/server";
import {
  getSessionUserStrict,
  SessionUnavailableError,
} from "@/lib/auth";
import { getAccessSnapshot } from "@/lib/access";

/** Guard helper for feature APIs — returns NextResponse error if blocked */
export async function assertFeatureAccess() {
  let user;

  try {
    user = await getSessionUserStrict();
  } catch (error) {
    if (error instanceof SessionUnavailableError) {
      return {
        user: null,
        error: NextResponse.json(
          { error: "Service temporarily unavailable" },
          { status: 503 },
        ),
      };
    }

    throw error;
  }

  if (!user) {
    return {
      user: null,
      error: NextResponse.json(
        { error: "Login required" },
        { status: 401 },
      ),
    };
  }

  const access = getAccessSnapshot(user);

  if (!access.allowed) {
    return {
      user,
      access,
      error: NextResponse.json(
        {
          error: "Trial ended. Unlock full access to continue.",
          code: "TRIAL_EXPIRED",
          access,
        },
        { status: 402 },
      ),
    };
  }

  return { user, access, error: null };
}

import { NextResponse } from "next/server";
import {
  getSessionUserStrict,
  SessionUnavailableError,
} from "@/lib/auth";
import { getReadinessForUser } from "@/lib/readiness";

export async function GET() {
  let user;

  try {
    user = await getSessionUserStrict();
  } catch (error) {
    if (error instanceof SessionUnavailableError) {
      return NextResponse.json(
        { error: "Service temporarily unavailable" },
        { status: 503 },
      );
    }

    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }

  if (!user) {
    return NextResponse.json(
      { error: "Login required" },
      { status: 401 },
    );
  }

  try {
    const readiness = await getReadinessForUser(user.id, user);
    return NextResponse.json({ readiness });
  } catch {
    return NextResponse.json(
      { error: "Could not compute readiness" },
      { status: 500 },
    );
  }
}

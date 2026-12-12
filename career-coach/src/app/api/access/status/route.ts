import { NextResponse } from "next/server";
import {
  getSessionUserStrict,
  SessionUnavailableError,
  publicUser,
} from "@/lib/auth";
import { getAccessSnapshot } from "@/lib/access";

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
    throw error;
  }

  if (!user) {
    return NextResponse.json({ error: "Login required" }, { status: 401 });
  }

  return NextResponse.json({
    user: publicUser(user),
    access: getAccessSnapshot(user),
  });
}

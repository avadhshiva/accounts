import { NextResponse } from "next/server";
import {
  getSessionUserStrict,
  SessionUnavailableError,
  publicUser,
} from "@/lib/auth";
import { getAccessSnapshot } from "@/lib/access";
import {
  countTotalMockSessionsUsed,
  getTotalMockSessionsLimit,
} from "@/lib/assessmentQuota";
import { interviewRepo } from "@/lib/db";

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
    return NextResponse.json({ user: null }, { status: 401 });
  }

  try {
    const interviews = await interviewRepo.listByUserId(user.id, 100);
    const mockSessionsUsed = countTotalMockSessionsUsed(interviews);
    const mockSessionsTotal = getTotalMockSessionsLimit(user);

    return NextResponse.json({
      user: publicUser(user),
      access: getAccessSnapshot(user),
      mockSessions: {
        used: mockSessionsUsed,
        total: mockSessionsTotal,
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Service temporarily unavailable" },
      { status: 503 },
    );
  }
}

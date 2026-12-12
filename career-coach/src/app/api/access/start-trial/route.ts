import { NextResponse } from "next/server";
import {
  getSessionUserStrict,
  SessionUnavailableError,
  publicUser,
} from "@/lib/auth";
import { getAccessSnapshot, PILOT_MODE, TRIAL_MINUTES } from "@/lib/access";
import { userRepo } from "@/lib/db";

export async function POST() {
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

  if (!PILOT_MODE) {
    return NextResponse.json({ error: "Pilot mode is off" }, { status: 403 });
  }

  if (user.trialStartedAt) {
    return NextResponse.json({
      user: publicUser(user),
      access: getAccessSnapshot(user),
      message: "Trial already started",
    });
  }

  let updated;

  try {
    updated = await userRepo.startTrial(user.id);
  } catch {
    return NextResponse.json(
      { error: "Service temporarily unavailable" },
      { status: 503 },
    );
  }

  if (!updated) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const trialDays = Math.max(1, Math.round(TRIAL_MINUTES / 60 / 24));
  const trialLabel =
    trialDays >= 2
      ? `${trialDays} days`
      : `${Math.round(TRIAL_MINUTES / 60)} hours`;

  return NextResponse.json({
    user: publicUser(updated),
    access: getAccessSnapshot(updated),
    message: `Trial started — explore freely for ${trialLabel}.`,
  });
}

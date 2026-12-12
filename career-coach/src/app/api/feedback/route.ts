import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { z } from "zod";
import {
  getSessionUserStrict,
  SessionUnavailableError,
} from "@/lib/auth";
import { feedbackRepo } from "@/lib/db";
import { enforceRateLimit, getClientIp } from "@/lib/rateLimit";

const schema = z.object({
  name: z.string().min(2).max(80),
  email: z.string().email(),
  section: z.string().min(1).max(80),
  type: z.enum(["issue", "suggestion", "remark"]),
  message: z.string().min(5).max(4000),
  rating: z.number().int().min(1).max(5),
});

export async function POST(req: Request) {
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
      { error: "Could not save feedback" },
      { status: 500 },
    );
  }

  try {
    const limited = await enforceRateLimit([
      {
        name: "feedback:who",
        id: user?.id ?? `ip:${getClientIp(req)}`,
        limit: 5,
        windowSec: 60 * 60,
      },
      {
        name: "feedback:ip",
        id: getClientIp(req),
        limit: 30,
        windowSec: 60 * 60,
      },
    ]);

    if (limited) return limited;
  } catch {
    return NextResponse.json(
      { error: "Service temporarily unavailable" },
      { status: 503 },
    );
  }

  let body;

  try {
    body = schema.parse(await req.json());
  } catch {
    return NextResponse.json(
      { error: "Could not save feedback" },
      { status: 400 },
    );
  }

  try {
    const entry = await feedbackRepo.create({
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      userId: user?.id,
      name: body.name.trim(),
      email: body.email.toLowerCase().trim(),
      section: body.section,
      type: body.type,
      message: body.message.trim(),
      rating: body.rating,
    });

    return NextResponse.json({ ok: true, id: entry.id });
  } catch {
    return NextResponse.json(
      { error: "Service temporarily unavailable" },
      { status: 503 },
    );
  }
}

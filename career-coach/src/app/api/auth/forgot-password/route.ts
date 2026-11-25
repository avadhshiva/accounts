import { NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { z } from "zod";
import { userRepo, passwordResetRepo } from "@/lib/db";
import { APP_NAME } from "@/lib/brand";
import { appBaseUrl, sendEmail } from "@/lib/email";
import { checkRateLimit, enforceRateLimit, getClientIp } from "@/lib/rateLimit";

const GENERIC_OK = {
  ok: true,
  message: "If that email is registered, a reset link has been sent.",
};

const schema = z.object({
  email: z.string().email(),
});

const TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

export async function POST(req: Request) {
  const ipLimited = await enforceRateLimit([
    { name: "forgot-password:ip", id: getClientIp(req), limit: 15, windowSec: 60 * 60 },
  ]);
  if (ipLimited) return ipLimited;

  try {
    const body = schema.parse(await req.json());
    const email = body.email.toLowerCase().trim();

    // Per-email cap stops reset-email bombing. It answers with the normal generic success so
    // the response never reveals whether an address is registered.
    const emailLimit = await checkRateLimit([
      { name: "forgot-password:email", id: email, limit: 3, windowSec: 60 * 60 },
    ]);
    if (emailLimit.limited) return NextResponse.json(GENERIC_OK);

    const user = await userRepo.findByEmail(email);
    let tokenRow = null;

    if (user) {
      const now = new Date();
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(now.getTime() + TOKEN_TTL_MS).toISOString();
      tokenRow = await passwordResetRepo.createToken({
        token,
        userId: user.id,
        email: user.email,
        expiresAt,
        createdAt: now.toISOString(),
      });
    }

    if (tokenRow) {
      const resetUrl = `${appBaseUrl()}/reset-password?token=${tokenRow.token}`;
      const sent = await sendEmail({
        to: tokenRow.email,
        subject: `${APP_NAME} — reset your password`,
        text: `Hi,\n\nClick this link to reset your password (valid for 1 hour):\n${resetUrl}\n\nIf you did not request this, you can ignore this email.\n`,
        html: `<p>Hi,</p><p>Click the link below to reset your password (valid for 1 hour):</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>If you did not request this, you can ignore this email.</p>`,
      });

      if (!sent.ok) {
        return NextResponse.json(
          { error: "Could not send reset email. Please try again later." },
          { status: 503 },
        );
      }
    }

    return NextResponse.json({
      ok: true,
      message: "If that email is registered, a reset link has been sent.",
    });
  } catch (e) {
    if (e instanceof z.ZodError) {
      return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
    }
    return NextResponse.json({ error: "Request failed" }, { status: 500 });
  }
}

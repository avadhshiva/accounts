# LaunchRole invite-based beta — launch checklist

Deployment target: **Render** (from `main`) with **Supabase** PostgreSQL. Full details, the variable
table and the migration procedure are in [`DEPLOY.md`](./DEPLOY.md).

## Before inviting anyone

- [ ] Render service tracks `main` of `avadhshiva/accounts`, root directory `career-coach`.
- [ ] Render **Environment** has: `AUTH_SECRET`, `DATABASE_URL`, `INVITE_CODES`, an AI key
      (`GEMINI_API_KEY` or `OPENAI_API_KEY`), `EMAIL_PROVIDER`, `BREVO_API_KEY`,
      `BREVO_SENDER_EMAIL`, `NEXT_PUBLIC_APP_URL`.
- [ ] `rate_limits` table applied in Supabase (SQL in `DEPLOY.md`) and verified.
- [ ] `TRIAL_MINUTES` confirmed (decide the trial length before telling students a number).
- [ ] `ALLOW_MANUAL_UNLOCK=false`.
- [ ] Live Render dashboard **Start Command** (Settings → Build & Deploy) is exactly
      `npm run db:migrate && npm start`. `render.yaml` only applies if the service is Blueprint-managed.
- [ ] Deploy finished and the log shows `Database schema applied successfully.`
- [ ] `TRUSTED_PROXY_HOPS` checked against real traffic (`1` is provisional; see `DEPLOY.md`).

## Smoke test (you first)

1. Open the Render URL on phone and laptop.
2. Sign up with a new email, start the trial.
3. Open `/unlock` and click **Start trial timer**.
4. Run a resume analysis and a mock interview.
5. Request a password reset and confirm the email arrives and the link opens your Render URL.
6. Submit feedback.

## Invite codes — not ready for self-service

**Invite-code activation is not ready for students.** There is no page or form to enter a code:
`/unlock` only starts the trial timer and shows trial status. The backend endpoint
(`POST /api/access/unlock`, logged-in session plus `{"method": "invite", "inviteCode": "..."}`) exists,
but no frontend uses it, and there is no verified manual activation process. Do not send codes to
students or promise activation until a redemption flow is implemented.

`INVITE_CODES` can still be set in the Render dashboard (comma-separated, from
`openssl rand -hex 12`, never committed) so the endpoint is ready when the UI exists. Unlock attempts
are rate limited (5 per 15 minutes per user).

## Message template

```
Hi! You're invited to the LaunchRole beta — campus→corporate prep (resume, mocks, roadmaps, aptitude).

🔗 https://YOUR-RENDER-URL

Steps:
1) Sign up with your real email
2) Open the Unlock page and start your trial timer
3) Try Resume, Interview, Learn, Aptitude
4) Tap Feedback — rate us and tell us what to improve

Honest feedback helps us build what students actually need. Thanks!
```

## If something breaks

| Problem | Fix |
|---------|-----|
| Deploy fails at start | Check the log: a failed migration or a missing/weak `AUTH_SECRET` / `DATABASE_URL` stops startup on purpose. During a deploy Render may keep the previous deployment serving; after a sleep cold start there is nothing to fall back to, so if Supabase is down the service may remain unavailable until Supabase recovers. |
| Resume/interview scoring fails (`AI_UNAVAILABLE`) | No AI key set, or the provider is down. |
| Password reset returns 503 | Brevo variables missing or sender not verified. |
| Reset link points to localhost | `NEXT_PUBLIC_APP_URL` unset at build time; set it and redeploy. |
| Slow first load | Render free tier sleeping; wait 30–60 seconds. |
| Too many attempts message | Rate limiting working as designed; wait for the window to pass. |

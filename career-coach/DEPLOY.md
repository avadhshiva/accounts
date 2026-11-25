# Deploying LaunchRole (Render + Supabase)

Render is the **only** supported deployment platform. Production runs from the **`main`** branch of
`avadhshiva/accounts`; the app lives in the `career-coach/` folder (`rootDir` in `render.yaml`).
Data is stored in **PostgreSQL (Supabase)**. The JSON file store is for local development only and
the server refuses to start in production without `DATABASE_URL`.

## Architecture

| Piece | Where |
|-------|-------|
| Web service | Render, from `render.yaml` (`pathly-pilot`) |
| Database | Supabase PostgreSQL, connected through `DATABASE_URL` |
| Email (password reset) | Brevo (or Resend) over HTTPS |
| AI scoring | Gemini and/or OpenAI |

## Environment variables

Set these in the Render dashboard (**Environment**). `render.yaml` declares them; variables marked
`sync: false` are never overwritten by a Blueprint sync. **Never commit real values.**

| Variable | Class | Notes |
|----------|-------|-------|
| `AUTH_SECRET` | Required, secret | 32+ random characters (`openssl rand -base64 48`). `render.yaml` generates one. Production refuses to start with a missing, short or placeholder value. Changing it signs everyone out. |
| `DATABASE_URL` | Required, secret | Supabase connection string (Project Settings → Database → URI). |
| `INVITE_CODES` | Secret | Configures the codes the backend invite endpoint (`POST /api/access/unlock`) accepts. Comma-separated private random codes (`openssl rand -hex 12`). Empty or unset disables redemption. There are no default codes. It does **not** provide self-service student activation: no UI for entering a code exists yet (see the note after the deploy checklist). |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` | At least one required, secret | With neither, resume and interview scoring return `AI_UNAVAILABLE`. |
| `EMAIL_PROVIDER` | Required, config | `brevo` (default) or `resend`. |
| `BREVO_API_KEY` | Required with Brevo, secret | Without a working email provider, password reset returns 503. |
| `BREVO_SENDER_EMAIL` | Required with Brevo, config | Must be a sender verified in Brevo. |
| `NEXT_PUBLIC_APP_URL` | Required, public | Your Render URL. Used in password-reset links and compiled in at **build** time, so set it before the build. |
| `TRUSTED_PROXY_HOPS` | Config (`1` in `render.yaml`) | Proxies in front of the app. `1` is provisional until verified against real Render traffic (see "Verify `TRUSTED_PROXY_HOPS`" below). Raise only if you add a CDN. |
| `PILOT_MODE` | Config (`true`) | Hides payment UI. |
| `TRIAL_MINUTES` | Config | Trial length in minutes. Value in `render.yaml` is the pilot default; confirm the intended value before launch. |
| `ALLOW_MANUAL_UNLOCK` | Config (`false`) | Keep `false`. |
| `NEXT_PUBLIC_APP_NAME` | Public (`LaunchRole`) | |
| `RESEND_API_KEY`, `EMAIL_FROM` | Optional | Only if `EMAIL_PROVIDER=resend`. |
| `NEXT_PUBLIC_FEEDBACK_FORM_URL` | Optional, public | Google Form button on `/feedback`. |

Do **not** set `STORAGE_BACKEND` or `ALLOW_MOCK_AI` in production (rejected or ignored).

## Database migrations

The schema (`src/lib/db/schema.sql`) is **additive and idempotent**: only `CREATE TABLE/INDEX IF NOT
EXISTS`, no `DROP`, `ALTER`, `DELETE` or `TRUNCATE`, so it cannot change or remove existing data. A
test enforces this.

`render.yaml` starts the service with `npm run db:migrate && npm start`:

- the migration runs **before the application starts**, on **every** start, and is a no-op once applied;
- if it fails, the process exits non-zero and **the application does not start**. Database
  connections time out after 10 seconds, so an unreachable database fails fast instead of hanging;
- during a **deploy**, a failed start fails that deploy, and Render may keep the previous deployment
  serving traffic until the new one is healthy. This depends on Render's deploy behaviour, so don't
  rely on it as a guarantee;
- a **cold start after the free plan sleeps also runs the migration**. If Supabase is unavailable at
  that moment, the service may remain unavailable until Supabase recovers. The previous deployment
  does not protect you here, because nothing is running to serve traffic.

`tsx` is a regular dependency (not a devDependency) so the start command can always run the migration.

> **Never run `npm run db:migrate` from your machine if `.env.local` contains production
> credentials.** It reads `.env.local`. Use the Supabase SQL Editor for manual changes.

### Recommended manual step before the first deploy of the rate-limit release

The production database is expected to already have the original tables but not `rate_limits`. This is
unverified: confirm the actual state with the verification query below. Apply the SQL once in the
**Supabase SQL Editor** before deploying (the automatic migration would also create it, but doing it
first lets you verify and avoids relying on the first boot):

```sql
CREATE TABLE IF NOT EXISTS rate_limits (
  key VARCHAR(100) PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits (window_start);
```

Verify (read-only):

```sql
SELECT to_regclass('public.rate_limits') AS rate_limits,
       to_regclass('public.users') AS users,
       to_regclass('public.idx_rate_limits_window') AS idx_rate_limits_window;
-- all three columns should be non-null
```

If `rate_limits` is missing, the app does not crash but **rate limiting silently fails open**
(`src/lib/rateLimit.ts`).

## Deploy checklist

1. In Render, confirm the service tracks branch **`main`** and the repo is `avadhshiva/accounts`.
2. Confirm every variable above is set in **Environment** (especially `DATABASE_URL`, an AI key, the
   Brevo values and `NEXT_PUBLIC_APP_URL`).
3. In Render (**Settings → Build & Deploy**), verify the live service **Start Command** is exactly
   `npm run db:migrate && npm start`. `render.yaml` only controls this when the service is managed or
   synchronised through the Blueprint. If the service was created by hand, the dashboard value wins
   and a start command of plain `npm start` means **no migration runs** (and `rate_limits` is never
   created). Fix the dashboard value if it differs.
4. Run the `rate_limits` SQL above in Supabase and verify it.
5. Merge to `main` through a pull request (CI must pass). Render auto-deploys `main` by default; if you
   want to control timing, turn auto-deploy off first and use **Manual Deploy**.
6. Watch the deploy log for `Database schema applied successfully.` followed by the server start. If the
   migration fails, the application will not start; read the error in the log before retrying. If the
   line is missing and the service still started, re-check the Start Command from step 3.
7. Smoke test the flows that exist in the UI: sign up with a new email, open `/unlock` and start the
   trial timer, run a resume analysis, trigger a password reset email.
8. Verify the client-IP setting against real traffic (see below).

### Verify `TRUSTED_PROXY_HOPS` after the first deploy

`TRUSTED_PROXY_HOPS=1` is **provisional**. It has not been verified against real Render traffic. The
rate limiter takes the client IP from the entry that many positions from the right of
`X-Forwarded-For` (`src/lib/rateLimit.ts`). If that entry is a shared proxy address instead of the
user's, all users share one rate-limit bucket (for example 20 signups per hour for the whole site).

The application does **not** currently expose the incoming `X-Forwarded-For` header, either in its
logs or in the UI. Verification therefore needs **temporary, controlled server-side diagnostic
logging**, used for one test request from a known network:

1. Add a temporary log line (on a short-lived branch, not a permanent change) that records only the
   minimum needed to identify the selected entry: the `X-Forwarded-For` entry count, and the entry
   `getClientIp()` selects. Do not log other headers, cookies, request bodies or any user data. Do not
   add a public diagnostic endpoint.
2. Deploy it and make a single request from a network whose public IP you know (for example your phone
   on mobile data).
3. Read the log and check that the selected entry is your real public IP. If it is a shared proxy
   address instead, adjust `TRUSTED_PROXY_HOPS` and repeat.
4. **Remove the diagnostic immediately** after verifying and redeploy. Client IPs must not be logged
   permanently.

Do this before inviting beta users. `TRUSTED_PROXY_HOPS=1` stays provisional until then, and this
document does not record a verified value.

**Invite codes are backend-only today.** There is no page or form where a user can enter an invite
code; `/unlock` only starts the trial timer and shows trial status. The redemption endpoint,
`POST /api/access/unlock`, exists. It requires a logged-in session (cookie) and a JSON body of
`{"method": "invite", "inviteCode": "<code>"}`, and it is rate limited. It is not an end-user workflow
and this document does not provide a verified test procedure for it. Until a redemption UI is built,
don't tell testers to redeem codes.

Render free tier sleeps when idle; the first request can take 30–60 seconds.

## Rollback

Use Render's **Rollback** to return to the previous deploy. Limitations:

- **Rolling back application code does not reverse database schema changes.** Tables and indexes
  already created (such as `rate_limits`) stay in Supabase. The migration only adds tables, so older
  code keeps working against the migrated database.
- **Rollback does not protect against a cold-start outage.** Every start, including a cold start after
  Render sleeps, runs the migration first. If Supabase is unavailable, the rolled-back deployment
  cannot start either, and the service may remain unavailable until Supabase recovers.

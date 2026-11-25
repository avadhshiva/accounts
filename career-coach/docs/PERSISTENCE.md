# Pathly — PostgreSQL persistence

Pathly stores production data in **PostgreSQL** (Supabase recommended). The legacy `data/db.json` file remains for **explicit local development only**.

## Storage modes

| Environment | Configuration |
|-------------|---------------|
| **Production (Render)** | `DATABASE_URL` required — no JSON fallback |
| **Local with Postgres** | `DATABASE_URL=postgresql://...` |
| **Local JSON dev** | `STORAGE_BACKEND=json` (omit `DATABASE_URL`) |

Production **must not** run without `DATABASE_URL`. The server refuses to start in production
with `STORAGE_BACKEND=json` or without `DATABASE_URL` (`next build` is exempt so CI can build
without a database).

> **Deploy order:** API rate limiting stores counters in the `rate_limits` table. Before deploying a release that uses PostgreSQL-backed rate limiting, apply the `rate_limits` SQL through the Supabase SQL Editor (exact SQL and verification query in [`DEPLOY.md`](../DEPLOY.md)).
> Do not run `npm run db:migrate` from a local environment configured with production credentials. If the table is missing, rate limiting fails open and requests are allowed; verify the table exists before relying on this protection.

## Setup (Supabase)

1. Create a project at [supabase.com](https://supabase.com)
2. Copy **Database → Connection string → URI** (use pooler if offered)
3. Set `DATABASE_URL` in Render (Environment) and, for local development only, in `.env.local`
4. Apply the schema. On Render this happens automatically on every start (see below). For a local
   development database only (never a production URL):

```bash
cd career-coach
npm install
npm run db:migrate
```

## Migrate existing `data/db.json`

If you have pilot data in `data/db.json`:

```bash
cd career-coach
DATABASE_URL=postgresql://... npm run db:import-json
# optional path: npm run db:import-json /path/to/db.json
```

This **upserts** records — it does not delete the JSON file or overwrite unrelated rows.

## Render deployment

1. Add environment variable in Render dashboard:
   - `DATABASE_URL` = your Supabase connection string (mark as secret)
2. Keep existing vars: `AUTH_SECRET`, `PILOT_MODE`, `TRIAL_MINUTES`, Brevo keys, etc.
3. `render.yaml` sets the start command to:

```
npm run db:migrate && npm start
```

   The schema uses only `CREATE ... IF NOT EXISTS`, so it is idempotent and never alters or deletes
   existing data. The free plan has no pre-deploy command or shell, which is why migration runs in
   the start command. Consequences:
   - The migration runs **before the application starts**, on **every** start.
   - If it fails, the **application does not start**. Database connections time out after 10 seconds.
   - During a deploy, a failed start fails that deploy; Render may keep the previous deployment
     serving traffic until the new one is healthy (not a guarantee).
   - A **cold start after the free plan sleeps also runs the migration**. If Supabase is unavailable
     then, the service may stay unavailable until the database recovers.
4. Apply the `rate_limits` SQL manually in Supabase before the first deploy of the rate-limit release
   (see [`DEPLOY.md`](../DEPLOY.md)).

## Schema

SQL lives in `src/lib/db/schema.sql`. Tables:

- `users` — accounts, trial, usage, session version
- `resumes` — resume analyses
- `interviews` — mock interview sessions
- `feedback` — pilot feedback
- `password_reset_tokens` — reset flow
- `user_progress` — learn lesson completions (`learn_completed` JSONB slug array)
- `aptitude_attempts` — foundation for future aptitude sync (unused by UI)
- `rate_limits` — hashed fixed-window counters for API rate limiting

## Learn progress API

Authenticated users (trial/active access):

- `GET /api/learn/progress` → `{ progress: { completed: string[], updatedAt } }`
- `PATCH /api/learn/progress` → body `{ completed: string[] }` (valid lesson slugs only)

Client sync (`src/lib/progress.ts`):

- On Learn entry: union-merge `pathly_learn_progress_v1` with server, dual-write
- Mark complete/incomplete: localStorage first, then PATCH (failure does not block UI)
- Cross-device incomplete is not perfectly reconciled — union merge preserves completions

## Tests

```bash
# JSON isolation test (no database)
STORAGE_BACKEND=json npm test

# Full PostgreSQL integration tests
DATABASE_URL=postgresql://... npm test
```

## Security

- Never commit `DATABASE_URL`
- Never expose `DATABASE_URL` to the browser (`NEXT_PUBLIC_*`)
- All queries use parameterized statements via `pg`

# Pathly — AI Career Coach (MVP)

Campus-to-corporate practice app for Indian engineering students:
- Resume ATS-style scoring + rewrites
- Mock interviews: **Technical/Coding**, **Aptitude**, HR, GenAI
- Learning tracks: GenAI, Coding & Technical, Aptitude & Reasoning
- **Interactive visual roadmaps** (click nodes, diagrams, checklists, progress %)
- Aptitude drill with explanations
- Free usage limits; full access is granted by a private invite code (see "Invite access" below)
- **Time-limited trial** after signup, started from `/unlock`; its length is set by `TRIAL_MINUTES`
- **Single active login** (new login signs out older sessions)

## Quick start (local development)

```bash
cd career-coach
cp .env.example .env.local
npm install
```

`.env.example` ships a **placeholder** `DATABASE_URL` that does not point to a real database. Before
`npm run dev`, edit `.env.local` and do one of the following:

- **JSON fallback (simplest, local only):** delete the `DATABASE_URL=` line and uncomment
  `STORAGE_BACKEND=json`. Data is kept in `data/db.json`. This is refused in production.
- **Real PostgreSQL:** replace `DATABASE_URL` with your own **non-production** database. Never point
  local development at the production Supabase database.

Also replace the placeholder `AUTH_SECRET` with a random string of 32+ characters. Then:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000)

1. Click **Start free** and create an account
2. Paste a resume on `/resume`
3. Try a mock interview on `/interview`
4. Complete a GenAI lesson on `/learn`
5. Open `/unlock` and click **Start trial timer** to begin your trial

### Invite access

Invite codes are configured server-side through `INVITE_CODES` (comma-separated, private, no defaults).
The server endpoint `POST /api/access/unlock` accepts `{ "method": "invite", "inviteCode": "..." }` for a logged-in user, but **the app currently
has no page or form for entering a code**; `/unlock` only starts the trial timer. There is no one-click
Pro button any more.

### Optional live AI

Add to `.env.local`:

```
GEMINI_API_KEY=your_key
# or
OPENAI_API_KEY=your_key
```

If neither key is set, resume and interview scoring fail with an `AI_UNAVAILABLE` error. For local
development only, set `ALLOW_MOCK_AI=true` in `.env.local` to use the built-in mock coach. Mock mode is
ignored when `NODE_ENV=production`, so it can never run on Render.

## Notes

- Production data lives in PostgreSQL (Supabase); `data/db.json` is local development only (`STORAGE_BACKEND=json`). Deployment: see `DEPLOY.md` (Render).
- Razorpay / GST / production legal review come after pilot feedback
- Do not promise placements in outreach messages

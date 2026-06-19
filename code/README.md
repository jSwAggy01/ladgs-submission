# OneKit E-Signatures — Application Code

Standalone web application: **React 18 + Vite + TypeScript** frontend, **Supabase**
backend (Postgres + Storage + Deno Edge Functions), **Anthropic Claude Vision** for
AI-assisted PDF field detection.

> This code was extracted from the OneKit desktop suite and adapted to run as a
> standalone web app. Every adaptation is tagged in-source with a
> `[STANDALONE-WEB ADAPTATION]` comment. See `../04-application-code.md` for the
> full file manifest and the as-built→web mapping.

> **⭐ Reviewers — fastest way to evaluate this: use Option B (local Docker), below.**
> One `supabase start` command stands up the entire backend (Postgres, Auth, Storage, Edge
> Functions) on your machine — no cloud account, no project provisioning, no deploy steps.
> Option A (cloud) is provided for completeness but is the heavier path.

## Layout

```
code/
├── index.html, vite.config.ts, package.json, tsconfig.json, tailwind.config.js
├── .env.example
├── frontend/                 # `@` alias → ./frontend  (mirrors the desktop @ → src/renderer)
│   ├── main.tsx, App.tsx, SignInScreen.tsx, index.css
│   ├── lib/supabase.ts
│   ├── context/{AuthContext,OrgContext}.tsx
│   ├── theme/hybrid.ts
│   ├── hooks/usePolling.ts
│   ├── components/shared/BrandIcons.tsx
│   └── tools/finance/        # the E-Signatures tool (sender side)
│       ├── FinanceApp.tsx (router)  FinanceShell.tsx
│       ├── DashboardView / DocumentsView / TemplatesView
│       ├── EnvelopeNew / EnvelopePrepare / EnvelopeDetail
│       ├── detection/        # AI-vision + anchor-text field-detection pipeline
│       ├── lib/, hooks/, components/, template-editor/
│       └── signedPdf.ts
└── supabase/
    ├── schema.sql            # consolidated DB schema — run this first
    ├── migrations/           # historical additive migrations (baseline reference)
    └── functions/
        ├── sign/             # recipient signing page + submit + flatten + completion emails
        ├── ai-detect-fields/ # Claude Vision proxy (browser → Anthropic)
        ├── email-send/       # transactional mail via Gmail (OAuth); Resend deprecated
        └── email-oauth/      # Gmail OAuth connect/disconnect/refresh
```

## Prerequisites
- Node 18+, the Supabase CLI, an Anthropic API key.
- For **Option A** (cloud): a Supabase project.
- For **Option B** (local): Docker Desktop.
- (Optional) A Google OAuth client for sending real invite emails from Gmail. *(Email
  delivery is Gmail-only — the old Resend fallback is deprecated. For local evaluation you
  don't need either: Supabase's Inbucket captures all outgoing mail.)*

## Option A — Cloud Supabase project *(optional; heavier path)*

```bash
# 1. Database
supabase link --project-ref YOUR-REF
psql "$SUPABASE_DB_URL" -f supabase/schema.sql      # creates tables, RLS, storage bucket

# 2. Edge functions
supabase functions deploy sign --no-verify-jwt
supabase functions deploy ai-detect-fields
supabase functions deploy email-send --no-verify-jwt
supabase functions deploy email-oauth --no-verify-jwt
supabase secrets set ANTHROPIC_API_KEY=sk-ant-...
supabase secrets set GOOGLE_CLIENT_ID=...           # optional Gmail send
supabase secrets set GOOGLE_CLIENT_SECRET=...

# 3. Frontend
cp .env.example .env          # fill VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY
npm install
npm run dev                   # http://localhost:5173
```

## Option B — Run entirely locally (zero cloud, Docker) ⭐ *recommended for reviewers*

`supabase start` runs the **whole stack** — Postgres, Auth, Storage, and the Edge
Functions — on your machine in Docker. Same `schema.sql`, same functions, no cloud
account. This is the simplest way for a reviewer to evaluate the project end-to-end.

```bash
# 1. Boot the local stack (first run pulls Docker images). It prints a local
#    API URL (http://127.0.0.1:54321) and an anon key — copy both.
supabase start

# 2. Schema is applied automatically.
#    `supabase start` runs supabase/migrations/ in order. The first migration
#    (00000000000000_initial_schema.sql) is the full CREATE from schema.sql; the
#    later dated migrations are additive ALTERs that no-op on top of it.
#    If you ever need a clean re-apply: `supabase db reset`.

# 3. Serve the edge functions locally and give them the AI key.
echo "ANTHROPIC_API_KEY=sk-ant-..." > supabase/functions/.env   # (gitignored)
supabase functions serve --env-file supabase/functions/.env --no-verify-jwt

# 4. Frontend → point at the LOCAL Supabase that `supabase start` printed.
cp .env.example .env
#   VITE_SUPABASE_URL=http://127.0.0.1:54321
#   VITE_SUPABASE_ANON_KEY=<anon key from `supabase start`>
npm install
npm run dev                       # http://localhost:5173
```

Notes for local mode:
- **Sign-in** uses a magic link. Local Supabase never sends real email — it routes the
  link to the bundled mail catcher (**Mailpit** on newer CLIs, **Inbucket** on older ones),
  reachable at the port shown by `supabase status` (typically `http://127.0.0.1:54324`).
  Open it there and click the link to finish sign-in.
- **Gmail is optional — you do not need it to run the full flow.** Signing *invites* are
  delivered by the `email-send` function via the Gmail API, so without a connected Gmail
  account no invite email is sent. Instead, every recipient's signing link is available on
  the envelope detail page via **"Copy signing link"** — paste it into a new tab to open the
  signing page. (Connecting Gmail additionally requires a Google Cloud OAuth client; skip it
  for evaluation.)
- The key `supabase start` prints may be a legacy `anon` JWT **or** a newer
  `sb_publishable_…` key — either works as `VITE_SUPABASE_ANON_KEY`.
- AI Detect still needs a real `ANTHROPIC_API_KEY`; without it the pipeline falls back to
  keyword/anchor-text detection. To control cost, the AI pass is **capped at the first 10
  pages** of a PDF (later pages use the free anchor-text pass) — see
  `../03-technical-implementation-guide.md`.

## Notes for reviewers
- The `migrations/` folder is the **additive history** (the base `sign_*` tables were
  created out-of-band in the original project); `schema.sql` is the **flattened
  end-state** and is the canonical way to stand up the DB.
- `email-send/index.ts` is the full transactional+marketing mailer from the source
  project; the E-Signatures flow uses only its `send_transactional` /
  `send_transactional_admin` actions (documented in `../03-technical-implementation-guide.md`).
- DOCX template editing (`template-editor/`, `TemplatesView`, `TemplateDetail`) is an
  **advanced** feature that depended on Electron's headless PDF renderer in the desktop
  build; it is included for completeness but is not part of the documented core flow. In the
  web build these screens degrade to a clear "desktop-only" message rather than erroring.
- The `sign` function is **fully self-contained** in this build: a direct browser hit to the
  signing link serves an inline HTML bootstrapper (the desktop build redirected to an
  externally-hosted page), and signed Storage URLs are rewritten from the internal Docker
  host to a browser-reachable one for local runs. Both are tagged `[STANDALONE-WEB
  ADAPTATION]` and are no-ops on a hosted Supabase deploy.
- The DB schema explicitly grants the PostgREST roles and pins `search_path` on the
  signup trigger (things hosted Supabase does automatically) so a from-scratch local DB
  authenticates and authorizes correctly. See `supabase/schema.sql`.

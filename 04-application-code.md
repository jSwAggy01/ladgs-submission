# Application Code — Manifest

The complete source lives under [`./code/`](./code). This document is the map: every file
with a one-line purpose, plus the **as-built → standalone-web** adaptations so a reviewer can
see exactly what changed when the tool was extracted from the OneKit desktop suite.

Run instructions: [`./code/README.md`](./code/README.md). Schema: [`./code/supabase/schema.sql`](./code/supabase/schema.sql).

---

## Adaptation summary (the only deviations from as-built source)

Every change is tagged in-source with `[STANDALONE-WEB ADAPTATION]`.

| File | As-built (Electron desktop) | Standalone (web) |
|---|---|---|
| `frontend/lib/supabase.ts` | IPC filesystem session storage | browser `localStorage`, `detectSessionInUrl` |
| `frontend/context/AuthContext.tsx` | `@sentry/electron`, IPC keep-alive | plain web; email magic-link sign-in |
| `frontend/context/OrgContext.tsx` | IPC `set-org-id`; org cols `slug/type/compliance_level` | localStorage only; cols match `schema.sql` |
| `tools/finance/detection/aiVisionDetector.ts` | `window.chat.visionDetect` (IPC) | `supabase.functions.invoke('ai-detect-fields')` |
| `tools/finance/hooks/useGmailConnection.ts` | `ipcRenderer.invoke('open-external')` | `window.open(url)` |
| `App.tsx`, `main.tsx`, `SignInScreen.tsx`, `index.html`, Vite/TS/Tailwind config | (was the OneKit shell) | **new** standalone web entry + scaffold |
| `supabase/functions/ai-detect-fields/` | (was the generic `chat-proxy` + main-process handler) | **new** focused Claude-Vision edge function; hardened with a top-level try/catch + 90s fetch timeout |
| `supabase/functions/sign/index.ts` | 302-redirect to an externally-hosted bootstrapper page; signed URLs use the gateway host | **inline** bootstrapper served from the function + `toPublicUrl` host rewrite → fully self-contained signing link |
| `supabase/schema.sql` | (hosted Supabase auto-grants roles + sets `search_path`) | explicit `grant`s to `anon/authenticated/service_role`, `search_path=public` on the signup trigger, and a non-recursive `kit_organization_members` policy — see `03-…` *Standalone / local-run adaptations* |
| `tools/finance/components/TemplateThumbnail.tsx`, `TemplateDetail.tsx`, `template-editor/TemplateEditor.tsx` | `window.signTemplates` Electron bridge | guarded → clean "desktop-only" message instead of erroring |
| `tools/finance/detection/{constants,fieldDetectionService,types}.ts` + `EnvelopePrepare.tsx` | (no page cap) | `AI_DETECT_PAGE_CAP` cost guard (10-page AI cap + oversized-doc confirm) |

Everything else is **verbatim source**.

---

## Frontend (`code/frontend/`)

### App scaffold (new for standalone)
| File | Purpose |
|---|---|
| `main.tsx` | React root render. |
| `App.tsx` | Providers (`AuthProvider`/`OrgProvider`) + auth gate + `/finance/*` router. |
| `SignInScreen.tsx` | Email magic-link sign-in. |
| `index.css` | Tailwind entry; defines `#onekit-main` (modal portal target). |

### Shared infrastructure (`@/…`)
| File | Purpose |
|---|---|
| `lib/supabase.ts` | Supabase browser client + `getValidSession`. *(adapted)* |
| `context/AuthContext.tsx` | `useAuth()` — user/session/signOut. *(adapted)* |
| `context/OrgContext.tsx` | `useOrg()` — current org for `org_id` scoping. *(adapted)* |
| `theme/hybrid.ts` | Design tokens (colors, shadows) used by the finance UI. |
| `hooks/usePolling.ts` | Generic polling loop (used by Gmail OAuth completion). |
| `components/shared/BrandIcons.tsx` | Brand/Google icons. |

### E-Signatures tool (`tools/finance/`) — core
| File | Purpose |
|---|---|
| `FinanceApp.tsx` | Tool router (dashboard/documents/templates/envelope/template routes). |
| `FinanceShell.tsx` | Tabbed shell (sidebar nav, page header, Gmail chip). |
| `DashboardView.tsx` | Status overview + recent envelopes + get-started band. |
| `DocumentsView.tsx` | Documents table: filter/search/paginate, per-row actions. |
| `EnvelopeNew.tsx` | Create envelope: upload PDF + add recipients. |
| `EnvelopePrepare.tsx` | Field-placement canvas + **AI Detect** + Review & Send. |
| `EnvelopeDetail.tsx` | Post-send status, recipients, audit, download, remind. |
| `ReviewAndSendModal.tsx` | Captures invite/completion subjects + custom body before send. |
| `signedPdf.ts` | Client-side signed-PDF stamping (download fallback). |
| `constants.ts` | Recipient color palette. |

### Detection pipeline (`tools/finance/detection/`) — the AI core
| File | Purpose |
|---|---|
| `fieldDetectionService.ts` | Orchestrator: AI-primary → anchor-text fallback → snap → dedup. |
| `aiVisionDetector.ts` | Claude Vision call (via edge fn) + parse/salvage + cache. *(adapted)* |
| `anchorTextDetector.ts` | Keyword/anchor-text fallback over the PDF text layer. |
| `geometricSnapper.ts` | Snap field boxes onto page lines/borders. |
| `deduplication.ts` | IoU-based overlap merge (`calculateIoU`, `deduplicateFields`). |
| `useFieldDetection.ts` | React hook wrapping the pipeline for `EnvelopePrepare`. |
| `constants.ts` | Keyword map, default field sizes, confidence thresholds, `AI_DETECT_PAGE_CAP` (cost guard). |
| `types.ts` | `FieldType`, `DetectionSource`, `DetectedField`, `DetectionResult` (incl. `aiPagesScanned`). |

### Helpers, hooks, UI primitives
| File | Purpose |
|---|---|
| `lib/recipientFormat.ts` | `deriveInitials` / `deriveFullName` (also mirrored in the `sign` fn). |
| `lib/inviteHtml.ts` | `buildSigningInviteHtml` (invite + reminder, HTML-escaped). |
| `lib/hardDeleteEnvelope.ts` | Cascading delete across `sign_*` + Storage. |
| `lib/relativeTime.ts` | Human relative timestamps. |
| `lib/gmailSendPermissionCopy.ts` | Copy for the Gmail send-scope notices. |
| `hooks/useGmailConnection.ts` | Gmail connect/disconnect + send-scope detection. *(adapted)* |
| `components/ui/*` | Button, IconButton, Badge, StatusPill, Tabs, KebabMenu, ModalPortal, Popover, FilterChip, EmptyState, ConfirmationModal. |
| `components/Gmail*`, `PageHeader`, `GetStartedBand`, `FinanceErrorBoundary` | Sidebar chip, permission banners/notices, header, onboarding, error boundary. |

### Advanced — DOCX templates (`tools/finance/template-editor/`, `Templates*`)
Included for completeness; **not part of the documented core flow** (depended on Electron's
headless PDF renderer — see `03-…§10`). Files: `TemplateEditor.tsx`, `TemplateFill.tsx`,
`fieldDetection.ts`, `editorCache.ts`, `types.ts`, `templateEditor.css`, `templates.ts`,
`TemplatesView.tsx`, `TemplateDetail.tsx`, `components/TemplateThumbnail.tsx`.

---

## Backend (`code/supabase/`)

| File | Purpose |
|---|---|
| `schema.sql` | **Consolidated DB schema** — all tables, RLS, indexes, storage bucket, signup trigger. The canonical reference; also copied verbatim as the `00000000000000_initial_schema.sql` migration. |
| `migrations/00000000000000_initial_schema.sql` | Full CREATE (copy of `schema.sql`) — runs first so `supabase start` / `supabase db reset` stand up the whole DB. |
| `migrations/2026*.sql` | Historical additive `ALTER` migrations; idempotent no-ops on top of the initial schema (kept as the evolution record). |
| `functions/sign/index.ts` | Recipient signing page (GET) + submit (POST) + flatten + completion emails. Self-contained: inline bootstrapper + `toPublicUrl` host rewrite. *(adapted)* |
| `functions/ai-detect-fields/index.ts` | **Claude Vision proxy** — auth, cache, model call; hardened (try/catch + fetch timeout). *(new)* |
| `functions/email-send/index.ts` | Transactional mail via Gmail (OAuth). E-Sign uses `send_transactional` / `send_transactional_admin`. (Resend fallback **deprecated/removed** — any dormant Resend branches are not part of the contract.) |
| `functions/email-oauth/index.ts` | Gmail OAuth auth/callback/refresh/disconnect. Gmail is **optional** for local eval — use "Copy signing link" instead. |
| `functions/_shared/ensureCronVault.ts` | Helper imported by `email-send` (cron Vault secret bootstrap); copied so `functions serve` resolves the import. |
| `config.toml` | Local Supabase config — boots the stack, sets per-function `verify_jwt`, and points Auth at `localhost:5173`. |

---

## Cross-reference

| Doc | Covers |
|---|---|
| `01-business-statement.md` | Problem, solution, quantitative + qualitative value. |
| `02-logical-structure.md` | Architecture, ERD, data-flow + sequence diagrams, state machine, trust boundaries. |
| `03-technical-implementation-guide.md` | Step-by-step build: DB, UI, detection algorithm, edge functions, flatten, email — the regeneration blueprint. |
| `04-application-code.md` | This manifest. |

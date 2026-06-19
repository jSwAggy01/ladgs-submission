# Technical Implementation Guide — OneKit E-Signatures

This is the build blueprint. It gives explicit, ordered instructions for constructing the
frontend UI, the database, and the API/edge-function calls, and shows exactly how they
interconnect. Pseudo-code is given for every non-obvious algorithm so the application can be
regenerated from this text alone.

> **Terminology:** "edge function" = a Deno function deployed to Supabase. "RLS" =
> Postgres Row-Level Security. Field coordinates are always **percentages of the page
> (0–100)** with a **top-left origin**.

---

## Part 0 — Project Setup

1. Create a Vite React-TS app. Add Tailwind. Install:
   `@supabase/supabase-js pdfjs-dist pdf-lib react-signature-canvas react-router-dom sonner @phosphor-icons/react date-fns mammoth`.
2. Configure the Vite alias `@ → ./frontend` (mirrors the source project's `@ → src/renderer`).
   All intra-app imports use `@/...`.
3. Create a Supabase project. Set the alias env vars `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`.
4. Set edge-function secrets in Supabase: `ANTHROPIC_API_KEY` (required for AI detection),
   plus optionally `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (for Gmail send).
5. Run `schema.sql` (Part 1) against the database, then deploy the four edge functions
   (Parts 4–8).

---

## Part 1 — Database Layer

Apply `code/supabase/schema.sql`. It creates, in order:

1. **Multi-tenancy primitives**
   - `kit_organizations(id, name, owner_id, is_personal, created_at)`
   - `kit_organization_members(org_id, user_id, role, primary key(org_id,user_id))`
   - `kit_email_connections(id, user_id, org_id, email_address, access_token, refresh_token,
     token_expires_at, granted_scopes, …)` — stores Gmail OAuth tokens.
2. **Domain tables** (full column lists in `schema.sql`; the ERD in
   `02-logical-structure.md §2` is the contract):
   - `sign_envelopes` — one row per signing transaction. `status ∈ {draft, sent, completed,
     voided, deleted}`. Carries `signed_pdf_path`, customizable `invite_subject` /
     `completion_subject` / `body_text`, and `previous_status` for reversible trash-restore.
   - `sign_documents` — the PDF(s) for an envelope. `storage_path` points into the
     `sign-documents` bucket. `document_hash` is the AI-cache key.
   - `sign_recipients` — `role ∈ {signer, cc}`; `status ∈ {sent, viewed, signed, declined}`;
     a `unique token`; signing telemetry (`viewed_at`, `signed_at`, `ip_address`); reminder
     bookkeeping (`last_reminded_at`, `reminder_count`).
   - `sign_fields` — `field_type ∈ {signature, initials, full_name, date_signed, textbox,
     checkmark}`; `(x, y, width, height)` as page percentages; `value` (submitted text or a
     signature **data-URI**); `placed_by_recipient`; AI metadata (`confidence`,
     `detection_source`, `near_text`).
   - `sign_audit_log` — append-only `(actor_email, action, metadata jsonb)`.
   - `ai_field_analysis_cache` — `unique(document_hash, page_number)` storing the model's raw
     JSON per page.
3. **RLS**: enable on every table. For the four org-shared tables (`sign_envelopes`,
   `sign_documents`, `sign_recipients`, `sign_fields`) the policy is:

   ```sql
   USING ( EXISTS (SELECT 1 FROM kit_organization_members m
                   WHERE m.org_id = <table>.org_id AND m.user_id = auth.uid()) )
   ```

   The audit log is read/insert by org members; the AI cache is service-role only.
4. **Storage**: create a private `sign-documents` bucket. Objects live at
   `{user_id}/{envelope_id}/original.pdf` and `…/signed.pdf`. **The bucket is required and is
   created in `schema.sql` itself** (`insert into storage.buckets … on conflict do nothing`) —
   do not leave it to manual dashboard setup, or uploads fail on a fresh DB. Also add
   `storage.objects` RLS policies scoped to the first path segment so a user can read/write
   only their own folder:
   ```sql
   create policy "owner reads sign objects" on storage.objects for select
     using (bucket_id = 'sign-documents' and (storage.foldername(name))[1] = auth.uid()::text);
   create policy "owner writes sign objects" on storage.objects for insert
     with check (bucket_id = 'sign-documents' and (storage.foldername(name))[1] = auth.uid()::text);
   ```
   (The `sign` edge function uses the service role, which bypasses RLS; these policies are for
   the browser's own original-PDF upload.)
5. **Signup trigger**: `handle_new_user()` auto-creates a personal org + owner membership so
   every authenticated user immediately has an `org_id` to scope data by.

**Frontend rule:** every insert sets `org_id = currentOrg.id` (from `useOrg()`), and every
list query filters by `org_id`. Never rely on `auth.uid()` alone for domain data.

---

## Part 2 — Frontend UI Construction

### 2.1 App shell & routing
- `main.tsx` → `App.tsx`. `App` wraps everything in `AuthProvider` → `HashRouter` →
  auth gate. Unauthenticated users see `SignInScreen` (email magic-link). Authenticated
  users get `OrgProvider` + the finance router.
- `FinanceApp.tsx` defines routes (all under `/finance`):

  | Route | Screen |
  |---|---|
  | `/finance/dashboard` | `FinanceShell` → `DashboardView` (status counts, recent, get-started) |
  | `/finance/documents` | `FinanceShell` → `DocumentsView` (table: filter/search/paginate, per-row actions) |
  | `/finance/templates` | `FinanceShell` → `TemplatesView` (*advanced*; see appendix) |
  | `/finance/envelopes/new` | `EnvelopeNew` (upload + recipients) |
  | `/finance/envelopes/:id/prepare` | `EnvelopePrepare` (field canvas + AI detect + Review & Send) |
  | `/finance/envelopes/:id` | `EnvelopeDetail` (status, recipients, audit, download) |

### 2.2 EnvelopeNew (create + recipients) — `src/.../EnvelopeNew.tsx`
On submit (`handleCreate`), in order:
```
1. insert sign_envelopes { user_id, org_id, title, message, status:'draft' } → env
2. upload the PDF to Storage: `${user_id}/${env.id}/original.pdf`
3. insert sign_documents { envelope_id:env.id, org_id, name, storage_path, order_index:0 }
4. insert sign_recipients[] { envelope_id, org_id, name, email, role, order_index,
                              token: crypto.randomUUID().replace(/-/g,'') }
5. fire-and-forget insert sign_audit_log { action:'envelope_created', metadata:{title, recipient_count} }
6. navigate → /finance/envelopes/${env.id}/prepare
```
A `<datalist>` autocompletes recipient name/email from existing org contacts (read-only).

### 2.3 EnvelopePrepare (the field canvas) — `src/.../EnvelopePrepare.tsx`
- Render the PDF with `pdfjs-dist`: one `<canvas>` per page; on top of each page, render an
  absolutely-positioned overlay layer. Each field is a `<div>` positioned with
  `left/top/width/height` as **percentages**, so it tracks the page at any zoom.
- A field is `{ id, fieldType, page, x, y, width, height, recipientId, detectionSource,
  confidence }`. Fields are draggable and resizable on the canvas; a palette adds new fields;
  each field has a recipient color and a type.
- **Fit-to-width on first open**: measure the container and pick the largest discrete zoom
  level that fits, so a Letter page never opens overscaled.
- The **"AI Detect"** button runs the detection pipeline (Part 3) and merges the returned
  fields into the canvas.
- The **"Send Document"** button opens `ReviewAndSendModal` (Part 2.4).

### 2.4 ReviewAndSendModal — `components/ReviewAndSendModal.tsx`
Captures and persists, before sending:
- `invite_subject` (default `"{senderName} sent you \"{title}\" to sign"`)
- optional `message`
- (Advanced) `completion_subject`, and `body_text` (custom intro paragraph; ≤500 chars).
Subject inputs are sanitized to strip CR/LF/control chars (header-injection guard). On
confirm it calls `handleSend` (Part 5).

> **`message` and `body_text` are two distinct columns on `sign_envelopes` — not the same
> field.** `message` is the sender's optional free-text note shown to the recipient;
> `body_text` is an optional custom intro paragraph that *replaces* the canned
> "{sender} sent you {title} to sign" line in the invite email when set. Both are nullable;
> persist them independently.

### 2.5 EnvelopeDetail — `src/.../EnvelopeDetail.tsx`
Shows status, per-recipient progress (viewed/signed timestamps), the audit trail, a
**Download Signed PDF** button (fast-path to `signed_pdf_path`, fallback to client stamping
via `signedPdf.ts`), and **Send Reminder** (re-sends the invite with a 1-hour cooldown).
While `status='sent'` and the tab is foregrounded, it silently polls every 20 s.

---

## Part 3 — AI Field-Detection Pipeline (the agentic/LLM core)

Entry point: `detection/fieldDetectionService.ts → runFieldDetection(pdfDoc, options)`.
The pipeline is **AI-primary, anchor-text-fallback**, then geometric snap, then dedup.

### 3.1 Orchestrator algorithm
```
runFieldDetection(pdfDoc, { anthropicApiKey, documentHash, forceRedetect }):
  allFields = []
  aiPageLimit = min(pdfDoc.numPages, AI_DETECT_PAGE_CAP)   # cost guard, default 10
  for pageNum in 1..pdfDoc.numPages:
    page = pdfDoc.getPage(pageNum)
    dims = { widthPts, heightPts } from page.view
    pageFound = false

    # PRIMARY: AI Vision (only if a key is present AND within the page cap).
    # The paid Claude call runs only on the first aiPageLimit pages; later pages
    # still get the free anchor-text pass below. Bounds cost to <=10 calls per
    # detect regardless of document length (see §3.7).
    if hasApiKey and pageNum <= aiPageLimit:
      try:
        ai = detectFieldsWithAi(page, pageNum, dims, documentHash)
        if ai.fields.length > 0:
          snapped = snapToGeometry(ai.fields, page, dims)
          allFields += snapped
          pageFound = true
      catch: pass   # fall through

    # FALLBACK: Anchor text (no key, or AI found nothing on this page)
    if not pageFound:
      text = detectAnchorText(page, pageNum, dims)
      allFields += text.fields

  return {
    fields: deduplicateFields(allFields),          # §3.4
    lowConfidenceCount: count(f.confidence < 0.70),
    ...
  }
```

### 3.2 AI Vision detector — `detection/aiVisionDetector.ts`
```
detectFieldsWithAi(page, pageNum, dims, documentHash):
  cacheKey = `${documentHash}:${pageNum}`
  if in-memory cache has cacheKey: return cached

  # 1. Render page → base64 PNG at 2× scale (pdf.js → <canvas> → toDataURL)
  base64 = renderPageToBase64(page, scale=2.0)

  # 2. Call the edge function (browser holds NO API key)
  rawText = supabase.functions.invoke('ai-detect-fields',
                                       { base64Image: base64, documentHash, pageNumber: pageNum }).raw

  # 3. Parse. Strip ```json fences. If JSON.parse fails (response truncated at max_tokens),
  #    SALVAGE every complete flat {…} object via regex /\{[^{}]*\}/g.
  fields = parseOrSalvage(rawText)

  # 4. Validate + normalize each field
  out = []
  for raw in fields:
    if raw.type not in {signature,initials,full_name,date_signed,textbox,checkmark}: continue
    if raw.confidence < 0.4: continue
    pct = clamp(raw.{x,y,width,height} * 100 into [0,100])      # model returns 0..1 normalized
    # backfill tiny boxes with DEFAULT_FIELD_SIZES[type]
    push { id:uuid, fieldType:raw.type, pageNumber:pageNum,
           x, y, width, height, confidence:raw.confidence,
           detectionSource:'ai', nearText:raw.near_text?.slice(0,30) }
  cache[cacheKey] = out
  return { fields: out, averageConfidence: mean(conf) }
```

**The model contract** (enforced by the `ai-detect-fields` system prompt — see Part 4):
the model returns **only** JSON `{ "fields": [ { type, x, y, width, height, confidence,
near_text } ] }` with **normalized 0.0–1.0** coordinates, top-left origin, placed in **blank
areas** (never on existing text), confidence ≥ 0.6, with type-specific aspect-ratio hints
(signatures wide, checkmarks small & square, etc.).

### 3.3 Anchor-text fallback — `detection/anchorTextDetector.ts` + `constants.ts`
```
detectAnchorText(page, pageNum, dims):
  items = page.getTextContent()                     # text + positions from the PDF text layer
  for item in items:
    label = item.text.lower().trim()
    for (fieldType, keywords) in FIELD_KEYWORD_MAP:  # e.g. signature ⇐ ["signature","sign here",...]
      if exact match:    confidence = 0.85
      elif substring:    confidence = 0.65
      else: continue
      # WEAK_KEYWORDS ("name","date","yes",...) only fire next to underscores/colons/blanks
      place a field of DEFAULT_FIELD_SIZES[fieldType] below the label (or to its right if inline)
  # Stage passes (skips later stages) if ≥80% of fields exceed confidence 0.75
```

### 3.4 Geometric snap + IoU dedup
- `geometricSnapper.ts`: nudge each field's edges onto detected horizontal/vertical page
  lines (table borders, signature rules) so boxes align to the form.
- `deduplication.ts`: merge overlaps.
```
deduplicateFields(fields, iouThreshold=0.3):
  sort fields by confidence DESC
  accepted = []
  for f in fields:
    if no accepted box has IoU(f, box) > 0.3: accepted.push(f)   # keep highest-confidence
  return accepted

IoU(a,b): if different page → 0; else intersectionArea / unionArea   # 0=no overlap, 1=identical
```

### 3.5 Caching (two layers)
- **In-memory** (per session) in `aiVisionDetector.ts`, keyed `documentHash:page`.
- **Durable** in Postgres `ai_field_analysis_cache` (`unique(document_hash, page_number)`),
  written by the edge function. Re-opening the same document → cache hit → **zero AI spend**.

### 3.6 API / MCP framing
The detection capability is a clean **tool boundary**: input = a page image (+ document
hash); output = a strict JSON list of typed, positioned fields. Today it is invoked as an
HTTP edge function. The same contract maps directly onto a **Model Context Protocol (MCP)
tool** — e.g. `detect_pdf_fields(image, document_hash) → Field[]` — so an external agent
could call field detection as a tool without code changes to the model prompt or the
response schema. This is the agentic seam of the application: a deterministic wrapper
(render → call → parse/salvage → snap → dedup → cache) around a single LLM vision call.

### 3.7 Cost control (page cap)
AI Vision bills **one Claude call per page**, so an unbounded loop would fan a large PDF
out into hundreds of calls on the first detect. The orchestrator caps the paid pass at the
first `AI_DETECT_PAGE_CAP` pages (default **10**, in `detection/constants.ts`); pages beyond
the cap still run the **free** anchor-text pass. The UI confirms before AI-scanning an
oversized PDF (*"this PDF has N pages; AI Detect will scan the first 10"*) and reports
*"scanned the first 10 of N pages"* afterward. Combined with the durable
`ai_field_analysis_cache` (§3.5), a repeat detect of the same document costs **zero**.
This is a client-side budget guard suitable for the sample; the production-scale answer is a
**per-user monthly quota enforced server-side** in `ai-detect-fields` (return `429` on
exceed) — the same pattern OneKit's chat proxy already uses.

---

## Part 4 — `ai-detect-fields` Edge Function

`code/supabase/functions/ai-detect-fields/index.ts`. Responsibilities:
1. **Auth**: require `Authorization: Bearer <supabase JWT>`; verify with the service-role
   client's `auth.getUser(token)`.
2. **Cache read**: if `(documentHash, pageNumber)` present, return the stored
   `raw_response` (no model call).
3. **Call Claude Vision** with:
   - `model: 'claude-opus-4-7'`, `max_tokens: 4096` (dense forms emit 20+ fields; 1024 truncated the JSON).
     > **Use this model ID verbatim.** `claude-opus-4-7` is a current Anthropic model — it may
     > post-date your training data, but it is **not** a typo and must **not** be substituted
     > with an older model (e.g. `claude-3-opus-*`). `ai-detect-fields` enforces a model
     > allow-list, so the string must match exactly. If you need a different model, change it
     > in one place (the `VISION_MODEL` constant) and add it to the allow-list.
   - `system`: the field-detector prompt (returns ONLY the JSON schema above; blank-area
     placement rules; per-type size hints).
   - `messages`: one user turn = `[ { image: base64 PNG }, { text: "Identify all fillable
     fields in this document page." } ]`.
4. **Cache write**: upsert the parsed JSON into `ai_field_analysis_cache`.
5. Return `{ raw: "<model text>" }` (the same string shape the renderer parses).

The `ANTHROPIC_API_KEY` lives only in this function's secrets.

---

## Part 5 — Sending Invites (`handleSend` → `email-send`)

In `EnvelopePrepare.handleSend` (invoked by ReviewAndSendModal):
```
1. Persist sign_fields (sender-placed). For initials/full_name fields, pre-compute value
   from the recipient's name (deriveInitials / deriveFullName) so they render as locked stamps.
2. update sign_envelopes { status:'sent', invite_subject, completion_subject, body_text }
3. for each recipient where role='signer':
     link = `${SUPABASE_URL}/functions/v1/sign?token=${recipient.token}`
     html = buildSigningInviteHtml({ mode:'invite', senderName, title, link, bodyText })
     POST email-send { action:'send_transactional', to_email, to_name, subject, html, allow_fallback:true }
4. insert sign_audit_log { action:'envelope_sent', metadata:{ delivered, via:provider } }
5. navigate → /finance/envelopes/${id}
```
- `buildSigningInviteHtml` (`lib/inviteHtml.ts`) HTML-escapes all user input; `mode:'reminder'`
  swaps the badge + prepends a nudge line (reused by Send Reminder).
- The envelope flips to `sent` even if a delivery fails (the link is valid/copyable); the
  audit metadata records per-recipient delivery status so the detail page can warn if an
  invite could not be delivered.

### `email-send` transactional contract (`functions/email-send/index.ts`)
- `action:'send_transactional'` — user-JWT path; sender = caller.
- `action:'send_transactional_admin'` — service-role path; caller names `from_user_id`
  (used by the `sign` function for completion emails).
- Body: `{ from_user_id?, org_id, to_email, to_name?, subject, html, from_name? }`.
- Behavior: look up the sender's `kit_email_connections` row → refresh the Gmail token if
  near expiry → send via the Gmail API (`messages/send`, RFC-2822 MIME). Log every send to
  `kit_emails` with `send_type:'transactional'`, **no unsubscribe footer, no tracking**.

> **Email delivery is Gmail-only.** A prior version of `email-send` carried a Resend fallback
> mailer; **Resend has been deprecated and removed** from the delivery path. Sending now
> requires the sender to have connected Gmail (OAuth) with the `gmail.send` scope. The
> shipped `email-send/index.ts` may still contain dormant Resend branches — they are not part
> of the documented contract and should not be relied on.
>
> **For local evaluation, Gmail is not required.** Supabase's local mail catcher (Mailpit/
> Inbucket) captures the magic-link **sign-in** email (sent by Supabase Auth over SMTP), so
> sign-in always works. **Signing invites**, however, go through `email-send` → the Gmail
> API, so without a connected Gmail account no invite email is produced. The evaluator opens
> the signing page directly via **"Copy signing link"** on the envelope detail page — the
> envelope is `sent` and the token link is live regardless of email delivery (see
> `code/README.md`).

---

## Part 6 — Recipient Signing (`sign` Edge Function)

`code/supabase/functions/sign/index.ts` is the entire recipient experience. It returns HTML
wrapped in a JSON envelope (hosted Supabase rewrites `text/html` → `text/plain`, so a thin
bootstrapper page unwraps it). **Standalone adaptation:** a direct browser hit (no
`X-Bootstrapper` header) is served an **inline** bootstrapper from this same function — a
tiny HTML shell that re-requests the JSON and renders it — instead of redirecting to an
externally-hosted page. So the signing link is fully self-contained with no external
dependency. (Set `SIGN_BOOTSTRAPPER_URL` to opt back into an external page on hosted
deploys.) Signed Storage URLs are also rewritten from the internal gateway host to a
browser-reachable one (`toPublicUrl`) so the PDF, the submit endpoint, and the completed-PDF
download all work from the browser; on hosted Supabase the host is already public, so the
rewrite is a no-op.

> **Why the rewrite is needed (concrete).** Inside the local Supabase edge runtime, the
> `SUPABASE_URL` env var is the **internal Docker host `http://kong:8000`**, so
> `createSignedUrl(...)` returns URLs like `http://kong:8000/storage/v1/...` that the user's
> browser cannot reach. `toPublicUrl(u)` replaces that internal origin with a browser-facing
> one (`PUBLIC_SUPABASE_URL`, default `http://127.0.0.1:54321`):
> ```ts
> const PUBLIC_SUPABASE_URL = Deno.env.get('PUBLIC_SUPABASE_URL') ?? 'http://127.0.0.1:54321';
> const toPublicUrl = (u: string) =>
>   SUPABASE_URL.includes('kong:') ? u.replace(SUPABASE_URL, PUBLIC_SUPABASE_URL) : u;
> ```
> Apply it to **every** URL handed to the browser: the original-PDF signed URL, the page's
> POST-back endpoint, and the completed-PDF download URL. The `kong:` guard makes it a no-op
> on hosted Supabase (where `SUPABASE_URL` is already the public `https://…` origin).

### 6.1 GET `/sign?token=…`
```
1. load sign_recipients by token (single). 404 if missing.
2. guard: role must be 'signer' (403); envelope.status must be 'sent' (410);
          if already 'signed' → friendly "already signed" page.
3. update recipient { status:'viewed', viewed_at } (first view only)
4. mint a 1-hour signed URL for the original.pdf
5. load THIS document's fields. Strip `value` from fields not owned by this recipient and
   render them as non-interactive "ghost" footprints (so the signer sees where others sign).
6. return a self-contained HTML page: pdf.js renderer + absolutely-% -positioned field
   overlays + a signature-pad modal (canvas → trimmed PNG data-URI) + a Finish button.
```
- Sender-placed `initials` / `full_name` / `date_signed` render as **sealed auto-stamps**
  (locked). Other fields are editable. The signer may also place their own fields
  (signature / date_signed / textbox / checkmark).
- Finish is enabled once ≥1 field is filled or placed (server saves whatever is provided).

### 6.2 POST `/sign?token=…`
Body `{ values: {fieldId→string}, newFields: NewField[], _token }`:
```
1. re-validate token + status
2. for (fieldId,val) in values: update sign_fields.value where id=fieldId AND recipient_id=rec.id
3. for nf in newFields: insert sign_fields { …nf, recipient_id, placed_by_recipient:true }
4. update recipient { status:'signed', signed_at:now(), ip_address }
5. insert sign_audit_log { action:'recipient_signed', metadata:{ values_count, new_fields } }
6. if ALL signer recipients are 'signed':
     flattenAndStoreSignedPdf()        # §7
     update sign_envelopes { status:'completed', signed_pdf_path }
     sendCompletionEmails()            # §8
     insert sign_audit_log { action:'envelope_completed' }
7. return success
```
Writes are always scoped by `recipient_id`, so the wider GET select does not widen the write
surface.

---

## Part 7 — PDF Flatten Algorithm (`flattenAndStoreSignedPdf`, pdf-lib)

```
1. download original.pdf bytes from Storage
2. load ALL sign_fields (all recipients) for the envelope, with their values
3. pdfDoc = PDFDocument.load(bytes); font = Helvetica
4. for field in fields where value is present:
     page = pdfDoc.getPage(field.page - 1)
     # convert % coords → PDF points (origin bottom-left, so flip y)
     px = field.x/100 * pageWidth
     py = pageHeight - (field.y/100 * pageHeight) - boxHeight
     switch field.field_type:
       signature:  embed data-URI image (PNG/JPEG) → drawImage scaleToFit box
       checkmark:  if value in {true,1,on}: draw two angled lines (a ✓)
       text/date/initials/full_name:
         size = 12; while textWidth(value, size) > boxWidth and size > 7: size--
         if still too wide: truncate with an ellipsis
         draw centered horizontally in the box
5. flatten the AcroForm (remove widgets) so fields can't be re-edited
6. upload to `${user_id}/${envelope_id}/signed.pdf`
7. set sign_envelopes.signed_pdf_path
```
The signature canvas captures a **bbox-trimmed PNG**, so `scaleToFit` fills the field rather
than leaving canvas whitespace.

---

## Part 8 — Completion Emails (`sendCompletionEmails`)

When the envelope completes, the `sign` function:
```
1. load all recipients (names, emails, roles, signed_at)
2. resolve the sender's email via the service-role admin API (auth.admin.getUserById)
3. mint a 30-day signed URL to signed.pdf
4. POST email-send { action:'send_transactional_admin', from_user_id: envelope.user_id, org_id, … } to:
     - the SENDER  → "✓ \"{title}\" has been fully signed" + signer table + download CTA
     - each signer → "Your signed copy of \"{title}\"" + download CTA
     - each cc      → "Signed copy (CC)"
   subject honors envelope.completion_subject (fallback to the default above)
5. on any failure: insert sign_audit_log { action:'completion_emails_failed', metadata:{error} }
```

---

## Part 9 — How It All Interconnects (recap)

```
Browser SPA ──supabase-js──▶ Postgres (RLS by org_id)        ← system of record
     │  └─uploads/signed URLs─▶ Storage 'sign-documents'
     │
     ├─AI Detect──▶ ai-detect-fields ──▶ Anthropic Claude Vision   (+ ai_field_analysis_cache)
     │
     ├─Send──────▶ email-send (send_transactional) ──▶ Gmail (OAuth)
     └─Connect───▶ email-oauth ──▶ Gmail OAuth ──▶ kit_email_connections

Recipient Browser ──GET/POST /sign?token──▶ sign edge fn ──▶ Postgres + Storage
                                                    └─on complete─▶ pdf-lib flatten
                                                    └─────────────▶ email-send (completion copies)
```
Authorization model: the SPA uses the user's Supabase JWT (RLS does the rest); edge functions
hold all third-party secrets; the signing page is a public, token-gated surface.

---

## Part 10 — Advanced Features (Appendix)

These exist in the source and in `code/` but are **outside the documented core flow**. Each
can be added after the core is working.

- **DOCX templates.** 8 bundled `.docx` templates (NDA, waiver, offer letter, …) with
  `[Field Name]` placeholders. `template-editor/` parses DOCX → HTML (mammoth.js), lets the
  sender edit and fill sender-side values, then renders to a PDF. *In the desktop build this
  used Electron's headless `printToPDF`; a standalone web port would render via a headless
  service or a client HTML-to-PDF library.*
- **Gmail send-scope gating.** If a Gmail account is connected but never granted
  `gmail.send`, the UI blocks sending and prompts a re-consent (`useGmailConnection`,
  `granted_scopes`, `GmailSendPermissionNotice`).
- **Reminders with cooldown.** Re-send the invite to pending signers; 1-hour client cooldown;
  `last_reminded_at` / `reminder_count` + a `reminder_sent` audit row.
- **Mobile signing layout.** The `sign` page hides the field palette on small screens, scales
  PDF render width dynamically, and widens the signature stroke.
- **Trash & restore.** Soft-delete stashes `previous_status`; restore returns the document to
  its prior state.
- **Recipient ghost overlays.** Other signers' field footprints are shown (values stripped)
  so a signer doesn't drop a field on someone else's spot.

### Standalone / local-run adaptations (required to boot a from-scratch DB)
Hosted Supabase does several things automatically that a self-built schema must do
explicitly. A regenerated build that skips these will compile but fail at runtime, so they
are part of the core, not optional polish:
- **PostgREST role grants.** `schema.sql` runs `grant … on all tables/sequences in schema
  public to anon, authenticated, service_role` (+ matching default privileges). Without
  them, every authenticated query returns **403 "permission denied for table"** before RLS
  is even evaluated.
- **Signup trigger `search_path`.** `handle_new_user` (auto-creates a personal org on signup)
  is `SECURITY DEFINER` **with `set search_path = public`** and schema-qualified inserts. It
  fires as the `supabase_auth_admin` role, whose default `search_path` excludes `public`;
  without the pin, signup fails with **"relation kit_organizations does not exist"** → 500.
- **Non-recursive membership policy.** The `kit_organization_members` SELECT policy is
  `user_id = auth.uid()` only. A policy that sub-queries the same table recurses infinitely
  → **500**. Cross-table policies (the `sign_*` org checks) query membership from a *different*
  table, which is fine.
- **Storage bucket created in-schema.** The private `sign-documents` bucket and its
  `storage.objects` RLS policies are created by `schema.sql` (Part 1 §4), not left to manual
  dashboard setup — otherwise the original-PDF upload fails on a fresh DB.
- **Self-contained signing page + URL rewrite.** See Part 6 — inline bootstrapper (no
  external page) and `toPublicUrl` host rewrite (internal `kong:8000` → browser-reachable) for
  Storage URLs the recipient's browser must load.
- **Resilient `ai-detect-fields`.** A top-level try/catch + a 90s `AbortController` timeout
  around the Anthropic fetch turn a network stall or model error into a readable JSON error
  instead of an opaque `503` (which would silently trigger the anchor-text fallback).

> **Regeneration priority:** build Parts 1–9 first (the core). The advanced items above
> (DOCX templates … ghost overlays) are independent increments and should not block a working
> end-to-end signing flow. The **Standalone / local-run adaptations**, by contrast, are
> prerequisites for the app to run at all on a fresh Supabase instance.

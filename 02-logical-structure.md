# Logical Structure Document — OneKit E-Signatures

This document is the architectural blueprint of the system: the components, how data flows
between them, the relational model, the trust boundaries, and the envelope lifecycle. It is
written so an AI agent (or engineer) can reconstruct the *ecosystem* before reading any code.

---

## 1. System Overview

OneKit E-Signatures is a **single-page web application** backed by **Supabase**. There is no
custom application server — all server logic lives in **Deno Edge Functions** and **Postgres**
(with Row-Level Security). Two external services are called: **Anthropic (Claude Vision)**
for field detection, and **Gmail (OAuth)** for sending mail from the sender's own inbox.

> A C4 **container diagram** of this web architecture is provided at
> [`diagrams/ESign Tool (standalone) - C4 Container Diagram.pdf`](./diagrams/ESign%20Tool%20(standalone)%20-%20C4%20Container%20Diagram.pdf);
> the Mermaid diagram below is the same system in text form.

```mermaid
flowchart TB
  subgraph Client["Browser — React SPA (Vite)"]
    UI["Sender UI<br/>(Dashboard, Documents,<br/>EnvelopeNew/Prepare/Detail)"]
    DET["Field-detection pipeline<br/>(pdf.js render + AI + anchor-text)"]
    SDK["supabase-js client"]
  end

  subgraph Supabase["Supabase (Backend)"]
    DB[("Postgres<br/>sign_* tables + RLS")]
    ST[("Storage<br/>'sign-documents' bucket")]
    subgraph EF["Edge Functions (Deno)"]
      F_SIGN["sign<br/>(recipient signing page,<br/>submit, flatten, emails)"]
      F_AI["ai-detect-fields<br/>(Claude Vision proxy)"]
      F_MAIL["email-send<br/>(transactional mail)"]
      F_OAUTH["email-oauth<br/>(Gmail OAuth)"]
    end
  end

  subgraph External["External APIs"]
    ANTH["Anthropic<br/>Claude Vision"]
    GMAIL["Gmail API"]
  end

  SIGNER["Recipient's Browser<br/>(no install)"]

  UI --> SDK --> DB
  SDK --> ST
  DET --> F_AI --> ANTH
  UI -->|send| F_MAIL
  F_MAIL --> GMAIL
  UI -->|connect Gmail| F_OAUTH --> GMAIL
  SIGNER -->|"GET/POST /sign?token=…"| F_SIGN
  F_SIGN --> DB
  F_SIGN --> ST
  F_SIGN --> F_MAIL
```

### Component responsibilities

| Component | Responsibility |
|---|---|
| **React SPA** | All sender-side UI: create envelopes, place/assign fields, review & send, track status. Talks to Postgres/Storage directly via `supabase-js` (RLS enforces isolation). |
| **Field-detection pipeline** (in the SPA) | Renders each PDF page with `pdf.js`, orchestrates AI + anchor-text + geometric snapping + dedup, returns placed fields. |
| **`ai-detect-fields` edge fn** | Holds the Anthropic key server-side; takes a page image, calls Claude Vision, caches the result by document hash + page. |
| **`sign` edge fn** | The entire **recipient** experience: validates the token, serves a self-contained signing page, accepts the submission, flattens the signed PDF, and triggers completion emails. Public endpoint, token-gated. |
| **`email-send` edge fn** | Sends transactional mail (invites, reminders, completion copies) via the sender's Gmail (OAuth). |
| **`email-oauth` edge fn** | Runs the Gmail OAuth handshake and stores tokens in `kit_email_connections`. |
| **Postgres** | System of record. All `sign_*` tables, org tables, RLS policies. |
| **Storage** | The `sign-documents` private bucket: original PDFs and flattened signed PDFs. |

---

## 2. Entity-Relationship Model

```mermaid
erDiagram
  kit_organizations ||--o{ kit_organization_members : has
  kit_organizations ||--o{ sign_envelopes : owns
  sign_envelopes ||--o{ sign_documents : contains
  sign_envelopes ||--o{ sign_recipients : has
  sign_envelopes ||--o{ sign_audit_log : records
  sign_documents ||--o{ sign_fields : has
  sign_recipients ||--o{ sign_fields : "assigned to"

  kit_organizations {
    uuid id PK
    text name
    uuid owner_id FK
    bool is_personal
  }
  sign_envelopes {
    uuid id PK
    uuid org_id FK
    uuid user_id FK
    text title
    text status "draft|sent|completed|voided|deleted"
    text signed_pdf_path
    text invite_subject
    text completion_subject
    text message "optional sender note"
    text body_text "custom invite intro; replaces canned line"
    text previous_status
  }
  sign_documents {
    uuid id PK
    uuid envelope_id FK
    text storage_path
    int order_index
    text document_hash "AI cache key"
  }
  sign_recipients {
    uuid id PK
    uuid envelope_id FK
    text name
    text email
    text role "signer|cc"
    text token UK "signing-link secret"
    text status "sent|viewed|signed|declined"
    timestamptz viewed_at
    timestamptz signed_at
    text ip_address
  }
  sign_fields {
    uuid id PK
    uuid document_id FK
    uuid recipient_id FK
    text field_type "signature|initials|full_name|date_signed|textbox|checkmark"
    int page
    float x "% 0-100"
    float y "% 0-100"
    float width "%"
    float height "%"
    text value "submitted text / signature data-URI"
    bool placed_by_recipient
    float confidence
    text detection_source "manual|ai|anchor_text|..."
  }
  sign_audit_log {
    uuid id PK
    uuid envelope_id FK
    text actor_email
    text action
    jsonb metadata
    timestamptz created_at
  }
  ai_field_analysis_cache {
    uuid id PK
    text document_hash
    int page_number
    jsonb raw_response
  }
```

**Key modeling decisions**
- **Coordinates are percentages (0–100)** of the page, never absolute pixels — so a field
  renders identically in the sender canvas (any zoom) and on the recipient page (any device
  width/DPI).
- **A field belongs to a document and is assigned to a recipient.** `placed_by_recipient`
  distinguishes sender-placed fields from ones the recipient added themselves on the signing
  page.
- **`document_hash`** (SHA-256 of the PDF bytes) keys the AI cache, so re-opening the same
  document never re-bills the model.
- **`sign_recipients.token`** is the only credential needed to sign — the signing endpoint
  is public but unguessable.

---

## 3. Data-Flow — Create, Detect, and Send

```mermaid
sequenceDiagram
  participant S as Sender (SPA)
  participant DB as Postgres (RLS)
  participant STG as Storage
  participant AI as ai-detect-fields
  participant CL as Claude Vision
  participant M as email-send
  participant G as Gmail

  S->>DB: insert sign_envelopes (status=draft)
  S->>STG: upload original.pdf
  S->>DB: insert sign_documents (storage_path, document_hash)
  S->>DB: insert sign_recipients (name,email,role,token)
  Note over S: EnvelopePrepare — AI Detect
  loop each PDF page
    S->>S: render page → base64 PNG (pdf.js @2x)
    S->>AI: { base64Image, documentHash, page }
    AI->>DB: cache hit? → return cached JSON
    AI->>CL: vision request (system prompt + image)
    CL-->>AI: { fields:[{type,x,y,w,h,confidence,near_text}] }
    AI->>DB: upsert ai_field_analysis_cache
    AI-->>S: raw JSON
    S->>S: parse → snap to lines → percent coords
  end
  S->>S: deduplicate fields (IoU) → assign to recipients
  S->>DB: insert sign_fields
  Note over S: Review & Send
  S->>DB: update sign_envelopes (status=sent, subjects, body_text)
  loop each signer
    S->>M: send_transactional (invite html, signing link)
    M->>G: deliver
  end
  S->>DB: insert sign_audit_log (envelope_sent)
```

---

## 4. Data-Flow — Recipient Signs, Flatten, and Complete

```mermaid
sequenceDiagram
  participant R as Recipient (browser)
  participant SF as sign edge fn
  participant DB as Postgres
  participant STG as Storage
  participant M as email-send
  participant G as Gmail

  R->>SF: GET /sign?token=…
  SF->>DB: validate token, load envelope/doc/fields
  SF->>DB: update recipient status=viewed, viewed_at
  SF->>STG: signed URL for original.pdf (1h)
  SF-->>R: self-contained HTML signing page (pdf.js + fields)
  R->>R: fill fields / draw signature / place own fields
  R->>SF: POST /sign?token=… { values, newFields }
  SF->>DB: update sign_fields.value (sender-placed)
  SF->>DB: insert recipient-placed fields (placed_by_recipient=true)
  SF->>DB: recipient status=signed, signed_at, ip_address
  SF->>DB: insert sign_audit_log (recipient_signed)
  alt all signers done
    SF->>STG: download original.pdf
    SF->>DB: load all field values
    SF->>SF: pdf-lib stamp values + flatten AcroForm
    SF->>STG: upload signed.pdf
    SF->>DB: envelope status=completed, signed_pdf_path
    SF->>M: send_transactional_admin (completion copies)
    M->>G: deliver to sender + all signers/cc
    SF->>DB: insert sign_audit_log (envelope_completed)
  end
  SF-->>R: success
```

---

## 5. Envelope State Machine

```mermaid
stateDiagram-v2
  [*] --> draft: create + upload + place fields
  draft --> sent: send invites
  sent --> sent: recipient viewed/signed (partial)
  sent --> completed: last signer submits → flatten + email
  draft --> voided: cancel
  sent --> voided: cancel
  draft --> deleted: trash (remembers previous_status)
  sent --> deleted: trash
  completed --> deleted: trash
  deleted --> draft: restore (if no previous_status)
  deleted --> completed: restore (previous_status)
  voided --> [*]
  completed --> [*]
```

- `previous_status` is captured on soft-delete so **restore returns a document to exactly the
  state it held before** (e.g. a completed doc restores to completed, not to "voided").

---

## 6. Trust & Security Boundaries

| Boundary | Control |
|---|---|
| **Tenant isolation** | Every `sign_*` row has `org_id`; RLS requires the caller to be a member of that org (`kit_organization_members`). The browser cannot read another tenant's rows even with a valid session. |
| **API keys** | `ANTHROPIC_API_KEY` and the Google client secret live only in edge-function secrets — never in the browser bundle. The SPA calls `ai-detect-fields`/`email-send` with the user's Supabase JWT. |
| **Public signing endpoint** | `sign` is reachable without an account but is gated by the unguessable per-recipient `token`; role and envelope status are re-checked on every GET/POST. Writes are scoped to the token's `recipient_id`. |
| **Storage** | The `sign-documents` bucket is private. Recipients receive only a short-lived signed URL minted server-side by the `sign` function. |
| **Tamper resistance** | On completion the PDF is flattened (AcroForm widgets removed), so the signed artifact's fields can no longer be edited. |
| **Audit trail** | `sign_audit_log` is append-only; every view, signature, send, reminder, void, and completion is recorded with actor + timestamp (+ IP for signer actions). |

---

## 7. Technology Inventory

| Layer | Technology |
|---|---|
| Frontend | React 18, Vite, TypeScript, React Router, Tailwind CSS |
| PDF | `pdfjs-dist` (render), `pdf-lib` (stamp + flatten), `react-signature-canvas` |
| Backend | Supabase: Postgres + Row-Level Security, Storage, Deno Edge Functions |
| AI | Anthropic Claude Vision (`claude-opus-4-7`) via the `ai-detect-fields` function |
| Email | Gmail API (OAuth 2.0) |
| Auth | Supabase Auth (email magic-link / OTP) |

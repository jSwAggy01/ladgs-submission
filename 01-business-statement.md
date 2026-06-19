# Business Statement — OneKit E-Signatures

## 1. The Problem

Small businesses, founders, and public agencies routinely need to collect legally
meaningful signatures on documents — NDAs, offer letters, liability waivers, purchase
orders, lease agreements, consent forms. The incumbent tools that solve this (DocuSign,
Adobe Sign, HelloSign) have three persistent pain points:

1. **Cost.** Entry plans run **$15–$45 per user per month**, with per-envelope caps that
   push teams onto higher tiers. For a small office sending a few documents a week, that
   is hundreds of dollars a year for a feature that is conceptually simple.
2. **Setup friction.** Preparing a document means **manually dragging a field onto the page
   for every signature, initial, and date** — repetitive, error-prone work that scales
   linearly with document length. A 6-page form with a signature block per page is a dozen
   manual placements before anything can be sent.
3. **Tool sprawl & onboarding.** Each tool is a separate login, a separate vendor
   relationship, and a separate thing for non-technical staff to learn.

## 2. The Solution

**OneKit E-Signatures** is a standalone web application that lets a sender upload a PDF,
have **AI automatically detect and place the fillable fields**, assign recipients, and send
a tokenized signing link — with no software install for the signer. The signer opens the
link in any browser, fills the fields, and submits. The system then **flattens a
tamper-evident signed PDF** server-side and emails the finished copy to every party, while
recording a timestamped, IP-stamped **audit trail**.

The differentiating capability is the **AI field-detection pipeline**: the application
renders each PDF page to an image, sends it to **Claude's vision model**, and receives back
the normalized coordinates and types of every place a person needs to act
(signature / initials / full name / date / checkbox / text). A keyword/anchor-text
detector and geometric line-snapping refine or back up the model, and overlapping
detections are merged. The result is that a multi-page form is **ready to send in seconds**
instead of minutes of manual dragging — the sender reviews and adjusts rather than places
from scratch.

## 3. Core User Flow (one sentence per step)

1. **Create** an envelope and upload a PDF.
2. **Auto-detect** fields with one click (Claude Vision) — review/nudge the results.
3. **Assign** each field to a recipient and add their email.
4. **Send** — each recipient gets a unique signing link by email.
5. **Sign** — the recipient fills fields in the browser and submits.
6. **Complete** — when the last signer finishes, the server flattens the signed PDF and
   emails the final copy to everyone; the envelope is marked completed.

## 4. Business Value

### Quantitative

| Metric | Incumbent baseline | OneKit E-Signatures | Value |
|---|---|---|---|
| Subscription cost | $15–$45 / user / month | Self-hosted on Supabase + usage-metered AI (~cents per document) | **~90%+ cost reduction** for low-to-moderate volume |
| Time to prepare a 6-page form | ~2–4 min of manual field placement | ~5–15 s AI detection + light review | **~10× faster** document prep |
| Field-placement actions by the sender | 1 drag per field (≈12 on a 6-page form) | 0 (review only) | Eliminates the most tedious step |
| Software the signer installs | None (browser) | None (browser) | Parity — no signer friction |
| Re-billing on document re-open | Each AI call re-bills | Per-page result cached by document hash | **0 redundant AI spend** |

### Qualitative

- **Legally useful audit trail.** Every view and signature is logged with a timestamp and
  IP address (`sign_audit_log`), and the final artifact is a flattened PDF whose form
  fields can no longer be edited.
- **No signer onboarding.** The signing page is a self-contained, mobile-aware web page
  served from an edge function; the recipient needs only the emailed link.
- **Multi-tenant by construction.** Every record is organization-scoped and protected by
  row-level security, so a team — or, in a government context, a department — shares
  documents safely without data bleeding across tenants.
- **Cost is controllable.** AI usage is metered and cached; sending uses the org's own
  Gmail (or a fallback mailer), so there is no per-seat license to manage.

## 5. Who It's For

- **Founders & small businesses** that send a handful of documents a week and refuse to pay
  enterprise e-signature pricing.
- **Public-sector offices** (e.g. a city department) that need consent forms, waivers, and
  internal approvals signed quickly, with an audit trail, inside a tenant-isolated system.
- **Forward-deployed teams** extending a base platform: the org model + RLS + edge-function
  architecture is a clean foundation to layer vertical-specific document workflows onto.

## 6. Why It Wins

OneKit E-Signatures does not try to out-feature DocuSign. It wins on **consolidation,
price, and the single highest-leverage automation in the category** — turning the
minutes-long, manual "place every field" step into a one-click AI action — while keeping
the parts that matter for trust (audit trail, flattened output, tenant isolation) fully
intact.

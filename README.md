# OneKit E-Signatures — LADGS Sample Project Submission

**Candidate:** Jason De Leon · **Role:** Agentic Software Engineering Intern ·
**Department:** City of Los Angeles, Department of General Services

> As discussed with **Charles Huang** by phone, this packet submits **OneKit E-Signatures**
> — an AI-assisted document e-signature application I built — as a standalone sample project.

---

## What this is

A standalone **web application** that lets a sender upload a PDF, have **Claude Vision
automatically detect and place the signature/date/name fields**, send a tokenized signing
link, collect the signature in the recipient's browser, and produce a flattened, audit-logged
signed PDF. Stack: **React + Vite + TypeScript** frontend, **Supabase** backend (Postgres +
Row-Level Security + Storage + Deno Edge Functions), **Anthropic Claude Vision** for field
detection, **Gmail (OAuth)** for delivery.

## The four required components

| # | Component | File |
|---|---|---|
| 1 | **Business Statement** | [`01-business-statement.md`](./01-business-statement.md) |
| 2 | **Logical Structure Document** | [`02-logical-structure.md`](./02-logical-structure.md) |
| 3 | **Technical Implementation Guide** | [`03-technical-implementation-guide.md`](./03-technical-implementation-guide.md) |
| 4 | **Application Code** (manifest + source) | [`04-application-code.md`](./04-application-code.md) → [`code/`](./code) |

## Suggested reading order

1. `01-business-statement.md` — the problem and its value.
2. `02-logical-structure.md` — architecture, ERD, and data-flow diagrams (rendered as
   Mermaid; view on GitHub or any Mermaid-aware Markdown viewer).
3. `03-technical-implementation-guide.md` — the algorithmic, step-by-step build blueprint.
4. `04-application-code.md` + `code/` — the actual source, with a setup guide in
   [`code/README.md`](./code/README.md).

## Folder layout

```
ladgs-submission/
├── README.md                            ← you are here
├── 01-business-statement.md             ← Component 1
├── 02-logical-structure.md              ← Component 2
├── 03-technical-implementation-guide.md ← Component 3
├── 04-application-code.md               ← Component 4 (manifest)
├── code/                                ← Component 4 (source: frontend + supabase)
├── diagrams/                            ← architecture diagram(s)
└── screenshots/                         ← application screenshots
```

## For the Gemini regeneration test

Documents 1–3 are written as a self-contained blueprint: the schema (`02 §2`, and
`code/supabase/schema.sql`), every screen and its database operations (`03 Part 2`), the
**AI field-detection algorithm** with pseudo-code (`03 Part 3`), and every edge-function
contract (`03 Parts 4–8`) are specified explicitly. An agent should be able to regenerate the
core application — create envelope → AI-detect fields → send → recipient signs → flatten +
email — from the Markdown alone. Advanced features are clearly marked as a post-core appendix
(`03 Part 10`).

## Notes

- **Screenshots** in `screenshots/` walk the full flow in order: Dashboard → Create document
  → Place fields → AI Detect → Send → Activity → Sign → Completion → updated Activity →
  Documents → Templates *(mockup only)*. These were captured from the standalone web app
  running locally against a self-contained Supabase stack in Docker.
- **Diagram:** `diagrams/ESign Tool (standalone) - C4 Container Diagram.pdf` — a C4 container
  view of the **standalone web** architecture (Browser SPA + Supabase edge functions +
  Postgres/Storage + Claude Vision, with Anthropic and Gmail as external services).
- **Gmail is optional to run this** — see [`code/README.md`](./code/README.md). The signing
  link is opened directly via "Copy signing link"; no Google account or email delivery is
  required for evaluation.
- The code under `code/` was extracted from a larger desktop suite and adapted to run
  standalone on the web; every deviation is tagged `[STANDALONE-WEB ADAPTATION]` in-source
  and summarized in `04-application-code.md`.

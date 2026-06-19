// Supabase Edge Function: sign
// Serves a hosted signing page for envelope recipients.
// GET  /sign?token=xxx  → HTML signing page with PDF + fields
// POST /sign?token=xxx  → Submit signed field values + recipient-placed fields

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { PDFDocument, StandardFonts, rgb } from 'https://esm.sh/pdf-lib@1.17.1'
import type { PDFFont } from 'https://esm.sh/pdf-lib@1.17.1'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const supabase = () => createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)

// [STANDALONE-WEB ADAPTATION]
// Inside the local edge runtime, SUPABASE_URL is the internal docker host
// (http://kong:8000), so signed Storage URLs built from it are unreachable from
// the browser. Rewrite that internal host to a browser-facing URL for any URL
// we hand back to the client (the PDF to render, the completed-PDF download).
// On hosted Supabase, SUPABASE_URL is already the public https URL, so this is
// a no-op (the guard only fires for the kong:8000 internal host).
const PUBLIC_SUPABASE_URL = Deno.env.get('PUBLIC_SUPABASE_URL') || 'http://127.0.0.1:54321'
function toPublicUrl(u: string): string {
  return SUPABASE_URL.includes('kong:') ? u.replace(SUPABASE_URL, PUBLIC_SUPABASE_URL) : u
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Bootstrapper',
}

// [STANDALONE-WEB ADAPTATION]
// Hosted Supabase rewrites text/html → text/plain on the functions gateway, so
// the as-built OneKit app could not serve the signing page directly — it wrapped
// the HTML in JSON and let a static "bootstrapper" page (hosted on Vercel at
// onekit.co/sign) fetch that JSON and render it via document.write(). Direct
// browser hits were 302-redirected to that external page.
//
// The standalone app has no such external page (and the local gateway serves
// text/html fine), so SIGN_BOOTSTRAPPER_URL is UNSET by default and direct
// browser hits are handled by an inline bootstrapper served from this function
// (see serveInlineBootstrapper below). Set SIGN_BOOTSTRAPPER_URL only if you
// deploy to hosted Supabase and host your own bootstrapper page.
const SIGN_BOOTSTRAPPER_URL = Deno.env.get('SIGN_BOOTSTRAPPER_URL') || ''

// Inline bootstrapper: a tiny self-contained HTML page that re-requests THIS
// function (same URL + token) with the X-Bootstrapper header, unwraps the JSON
// { html } envelope, and renders it. Keeps the JSON contract that handleGet/
// handlePost already speak, with zero external dependency.
function serveInlineBootstrapper(): Response {
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Loading document…</title>
<style>html,body{height:100%;margin:0;font-family:system-ui,sans-serif}
.l{display:grid;place-items:center;height:100%;color:#6b6b6b}</style></head>
<body><div class="l">Loading document…</div>
<script>
(async function(){
  try {
    var res = await fetch(location.href, { headers: { 'X-Bootstrapper': '1' } });
    var data = await res.json();
    document.open(); document.write(data.html); document.close();
  } catch (e) {
    document.body.innerHTML = '<div class="l">Could not load the signing page. Please reopen your link.</div>';
  }
})();
</script></body></html>`
  return html(page)
}

function html(body: string, status = 200) {
  const headers = new Headers()
  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('Access-Control-Allow-Origin', '*')
  headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  headers.set('Access-Control-Allow-Headers', 'Content-Type')
  return new Response(body, { status, headers })
}
function jsonRes(data: Record<string, unknown>, status = 200) {
  const headers = new Headers()
  headers.set('Content-Type', 'application/json')
  headers.set('Access-Control-Allow-Origin', '*')
  return new Response(JSON.stringify(data), { status, headers })
}
// Supabase Edge Functions rewrite text/html → text/plain, so we wrap HTML
// inside a JSON envelope. The bootstrapper page fetches this JSON and
// renders the HTML client-side via document.write().
function htmlJson(body: string, status = 200) {
  return jsonRes({ html: body }, status)
}

// ── Shared: validate token and load context ──────────────────────────────────

interface SignContext {
  recipient: { id: string; name: string; email: string; role: string; status: string; token: string; envelope_id: string }
  envelope: { id: string; title: string; message: string | null; status: string; org_id: string; user_id: string; completion_subject: string | null }
  doc: { id: string; name: string; storage_path: string }
  // Includes every sender-placed field on the document — not just the current
  // recipient's. The signing page filters by recipient_id at render time so it
  // can show other recipients' field positions as non-interactive ghosts.
  fields: { id: string; recipient_id: string; field_type: string; page: number; x: number; y: number; width: number; height: number; required: boolean; value: string | null; placed_by_recipient: boolean | null }[]
  // Public roster (id + display name only) so the ghost overlays can label
  // which recipient owns each other-recipient field. No emails, no statuses,
  // no values — recipients only see names and field positions.
  roster: { id: string; name: string }[]
}

async function loadContext(token: string): Promise<SignContext | Response> {
  const db = supabase()
  const { data: rec, error: recErr } = await db
    .from('sign_recipients')
    .select('id, name, email, role, status, token, envelope_id')
    .eq('token', token)
    .single()
  if (recErr || !rec) return htmlJson(errorPage('Invalid or expired signing link.'), 404)
  if (rec.status === 'signed') return htmlJson(alreadySignedPage(rec.name))
  if (rec.role !== 'signer') return htmlJson(errorPage('This link is not for signing.'), 403)

  const { data: env } = await db.from('sign_envelopes').select('id, title, message, status, org_id, user_id, completion_subject').eq('id', rec.envelope_id).single()
  if (!env) return htmlJson(errorPage('Envelope not found.'), 404)
  if (env.status !== 'sent') return htmlJson(errorPage(env.status === 'completed' ? 'This document has already been completed.' : 'This envelope is no longer available for signing.'), 410)

  const { data: doc } = await db.from('sign_documents').select('id, name, storage_path').eq('envelope_id', env.id).order('order_index').limit(1).single()
  if (!doc) return htmlJson(errorPage('Document not found.'), 404)

  // All sender-placed fields on the document (recipient ghosts use the ones
  // that belong to other recipients). The POST handler still scopes writes
  // by recipient_id so this widened SELECT does not expand attack surface.
  const { data: fields } = await db.from('sign_fields').select('id, recipient_id, field_type, page, x, y, width, height, required, value, placed_by_recipient').eq('document_id', doc.id).order('page')

  const { data: roster } = await db.from('sign_recipients').select('id, name').eq('envelope_id', env.id).eq('role', 'signer')

  return { recipient: rec, envelope: env, doc, fields: fields || [], roster: roster || [] }
}

// ── GET: Serve signing page ──────────────────────────────────────────────────

async function handleGet(token: string, req: Request): Promise<Response> {
  const ctx = await loadContext(token)
  if (ctx instanceof Response) return ctx
  const { recipient, envelope, doc, fields, roster } = ctx
  const db = supabase()

  // Log view + update viewed_at (only on first view)
  await db.from('sign_recipients').update({ status: 'viewed', viewed_at: new Date().toISOString() }).eq('id', recipient.id).is('viewed_at', null)
  await db.from('sign_audit_log').insert({ envelope_id: envelope.id, org_id: envelope.org_id, actor_email: recipient.email, action: 'recipient_viewed', metadata: { recipient_name: recipient.name, ip: req.headers.get('x-forwarded-for') || 'unknown' } })

  // Generate a signed URL so the browser fetches the PDF directly (avoids timeout)
  const { data: signedUrlData, error: urlErr } = await db.storage.from('sign-documents').createSignedUrl(doc.storage_path, 3600)
  if (urlErr || !signedUrlData) return htmlJson(errorPage('Could not load document.'), 500)

  return htmlJson(signingPage(envelope, recipient, fields, roster, toPublicUrl(signedUrlData.signedUrl), token))
}

// ── POST: Submit signed fields + recipient-placed fields ─────────────────────

interface NewFieldPayload {
  field_type: string
  page: number
  x: number
  y: number
  width: number
  height: number
  value: string | null
}

interface SubmitPayload {
  values?: Record<string, string>
  newFields?: NewFieldPayload[]
  _token?: string
}

async function handlePost(token: string, req: Request): Promise<Response> {
  const ctx = await loadContext(token)
  if (ctx instanceof Response) return ctx
  const { recipient, envelope, doc } = ctx
  const db = supabase()

  let body: SubmitPayload
  try { body = await req.json() } catch { return jsonRes({ error: 'Invalid JSON' }, 400) }

  // 1) Save filled values for fields the sender pre-placed (existing behavior).
  const values = body.values ?? {}
  for (const [fieldId, value] of Object.entries(values)) {
    if (!fieldId) continue
    await db.from('sign_fields').update({ value }).eq('id', fieldId).eq('recipient_id', recipient.id)
  }

  // 2) Insert recipient-placed fields. Each row is owned by this recipient and
  //    flagged so the sender's prepare page can render them with the recipient
  //    color and so the recipient cannot ever be "blocked" by required logic
  //    on a field they themselves added.
  const newFields = Array.isArray(body.newFields) ? body.newFields : []
  if (newFields.length > 0) {
    const rows = newFields
      .filter(f => f && typeof f.field_type === 'string' && typeof f.page === 'number')
      .map(f => ({
        document_id: doc.id,
        recipient_id: recipient.id,
        org_id: envelope.org_id,
        field_type: f.field_type,
        page: f.page,
        x: f.x,
        y: f.y,
        width: f.width,
        height: f.height,
        required: false,
        value: f.value ?? null,
        placed_by_recipient: true,
      }))
    if (rows.length > 0) {
      const { error: insErr } = await db.from('sign_fields').insert(rows)
      if (insErr) console.error('Failed to insert recipient-placed fields:', insErr)
    }
  }

  // 3) Mark recipient signed.
  const ip = req.headers.get('x-forwarded-for') || 'unknown'
  await db.from('sign_recipients').update({ status: 'signed', signed_at: new Date().toISOString(), ip_address: ip }).eq('id', recipient.id)

  // 4) Audit log.
  await db.from('sign_audit_log').insert({
    envelope_id: envelope.id,
    org_id: envelope.org_id,
    actor_email: recipient.email,
    action: 'recipient_signed',
    metadata: {
      recipient_name: recipient.name,
      ip,
      signed_at: new Date().toISOString(),
      values_submitted: Object.keys(values).length,
      new_fields_placed: newFields.length,
    },
  })

  // 5) Mark envelope completed if all signers are done.
  const { data: allRecipients } = await db.from('sign_recipients').select('id, role, status').eq('envelope_id', envelope.id)
  const signers = (allRecipients || []).filter(r => r.role === 'signer')
  const allSigned = signers.every(r => r.status === 'signed' || r.id === recipient.id)
  if (allSigned) {
    await db.from('sign_envelopes').update({ status: 'completed' }).eq('id', envelope.id)
    await db.from('sign_audit_log').insert({ envelope_id: envelope.id, org_id: envelope.org_id, actor_email: 'system', action: 'envelope_completed', metadata: { completed_at: new Date().toISOString(), total_signers: signers.length } })

    // 6) Flatten — bake every saved field value onto a copy of the original
    // PDF and persist it as the canonical signed artifact. Best-effort: a
    // failure here doesn't reject the recipient's submit; the sender's
    // download buttons fall back to client-side stamping.
    let signedPath: string | null = null
    try {
      signedPath = await flattenAndStoreSignedPdf(db, envelope, doc)
      if (signedPath) {
        await db.from('sign_envelopes').update({ signed_pdf_path: signedPath }).eq('id', envelope.id)
      }
    } catch (err) {
      console.error('Flatten signed PDF failed (non-fatal):', err)
    }

    // 7) Fire completion emails — sender notification + copy to every signer
    // and CC recipient. Best-effort: any failure here is logged to
    // sign_audit_log but does not roll back completion. The emails are sent
    // through email-send's send_transactional_admin action so they ride the
    // Gmail-first / Resend-fallback path.
    try {
      await sendCompletionEmails(db, envelope, signedPath, signers)
    } catch (err) {
      console.error('Completion emails failed (non-fatal):', err)
      await db.from('sign_audit_log').insert({
        envelope_id: envelope.id,
        org_id: envelope.org_id,
        actor_email: 'system',
        action: 'completion_emails_failed',
        metadata: { error: String(err) },
      })
    }
  }

  return htmlJson(successPage(recipient.name, envelope.title))
}

// ── Completion emails (sender notification + signed copy to all parties) ────

interface CompletionSigner {
  id: string
  role: string
  status: string
}

async function sendCompletionEmails(
  db: ReturnType<typeof supabase>,
  envelope: SignContext['envelope'],
  signedPath: string | null,
  _signers: CompletionSigner[],
): Promise<void> {
  // Pull every signer's name + email + signed_at — needed both for the body
  // table and for addressing the per-recipient copies.
  const { data: recRows } = await db
    .from('sign_recipients')
    .select('id, name, email, role, signed_at')
    .eq('envelope_id', envelope.id)

  const allRecipients = (recRows ?? []) as { id: string; name: string; email: string; role: string; signed_at: string | null }[]
  const allSigners = allRecipients.filter(r => r.role === 'signer')

  // Sender's email — look up auth.users via service-role admin API.
  const { data: senderRes } = await db.auth.admin.getUserById(envelope.user_id)
  const senderEmail = senderRes?.user?.email ?? null
  const senderName = (senderRes?.user?.user_metadata?.full_name as string | undefined) ?? senderEmail ?? 'You'

  // Build a 30-day signed URL to the flattened PDF (if available) so the
  // download link in the email works without a Supabase session.
  let downloadUrl: string | undefined
  if (signedPath) {
    const { data: signed } = await db.storage
      .from('sign-documents')
      .createSignedUrl(signedPath, 60 * 60 * 24 * 30)
    if (signed?.signedUrl) downloadUrl = toPublicUrl(signed.signedUrl)
  }

  const signerLines = allSigners.map(s => ({
    name: s.name,
    email: s.email,
    signedAt: s.signed_at ? new Date(s.signed_at).toLocaleString() : '—',
  }))

  // Completion subject: honor the sender's customization captured in the
  // Review & Send modal; fall back to the canned ✓-prefixed string when
  // the column is null. Applied uniformly to the sender notification and
  // the per-signer copies (the CC line keeps its own subject — CCs are
  // explicitly informational and a custom completion subject would feel
  // out of context there).
  const customCompletionSubject = (envelope.completion_subject ?? '').trim()
  const senderSubject = customCompletionSubject || `✓ "${envelope.title}" has been fully signed`

  // Sender notification — only if we resolved an email.
  if (senderEmail) {
    const html = renderCompletionHtml({
      heading: 'Document fully signed',
      intro: `<strong style="color:#f8fafc;">"${escapeText(envelope.title)}"</strong> has been signed by all parties.`,
      signerLines,
      downloadUrl,
      ctaLabel: 'Download Signed PDF',
    })
    await postTransactional({
      from_user_id: envelope.user_id,
      org_id: envelope.org_id,
      to_email: senderEmail,
      to_name: senderName,
      subject: senderSubject,
      html,
      from_name: 'OneKit eSignatures',
      allow_fallback: true,
    })
  }

  // Send-completed-copy — one per signer AND each CC recipient.
  // CCs don't sign, but DocuSign-style they receive the completed copy here
  // (their first and only email for this envelope).
  const copyRecipients = allRecipients.filter(r => r.role === 'signer' || r.role === 'cc')
  for (const r of copyRecipients) {
    const isCc = r.role === 'cc'
    const html = renderCompletionHtml({
      heading: isCc ? 'Signed copy (CC)' : 'Your signed copy',
      intro: isCc
        ? `Hi ${escapeText(r.name)}, you were CC'd on <strong style="color:#f8fafc;">"${escapeText(envelope.title)}"</strong>. The document has been signed by all parties — a copy is below for your records.`
        : `Hi ${escapeText(r.name)}, <strong style="color:#f8fafc;">"${escapeText(envelope.title)}"</strong> has been signed by all parties. A copy is below for your records.`,
      signerLines,
      downloadUrl,
      ctaLabel: 'Download Signed PDF',
    })
    await postTransactional({
      from_user_id: envelope.user_id,
      org_id: envelope.org_id,
      to_email: r.email,
      to_name: r.name,
      subject: isCc
        ? `Signed copy: "${envelope.title}"`
        : (customCompletionSubject || `✓ Your signed copy of "${envelope.title}"`),
      html,
      from_name: 'OneKit eSignatures',
      allow_fallback: true,
    })
  }
}

function escapeText(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

interface CompletionTemplateOpts {
  heading: string
  intro: string
  signerLines: { name: string; email: string; signedAt: string }[]
  downloadUrl?: string
  ctaLabel: string
}

function renderCompletionHtml(opts: CompletionTemplateOpts): string {
  const rows = opts.signerLines
    .map(
      s => `
        <tr>
          <td style="padding:8px 12px;color:#cbd5e1;border-bottom:1px solid rgba(255,255,255,0.06);">${escapeText(s.name)}</td>
          <td style="padding:8px 12px;color:#94a3b8;border-bottom:1px solid rgba(255,255,255,0.06);">${escapeText(s.email)}</td>
          <td style="padding:8px 12px;color:#10b981;border-bottom:1px solid rgba(255,255,255,0.06);">${escapeText(s.signedAt)}</td>
        </tr>`,
    )
    .join('')
  const cta = opts.downloadUrl
    ? `<a href="${opts.downloadUrl}" style="display:inline-block;background:#10b981;color:white;text-decoration:none;font-weight:600;font-size:15px;padding:14px 28px;border-radius:10px;margin-bottom:28px;">${escapeText(opts.ctaLabel)} →</a>`
    : ''
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /></head>
<body style="font-family:Inter,Arial,sans-serif;background:#0a0b10;color:#e2e8f0;margin:0;padding:40px 20px;">
  <div style="max-width:600px;margin:0 auto;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);border-radius:16px;padding:40px 32px;">
    <div style="margin-bottom:24px;">
      <span style="display:inline-block;background:#10b981;color:white;font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px;letter-spacing:0.05em;">✓ COMPLETED</span>
    </div>
    <h1 style="font-size:22px;font-weight:700;margin:0 0 8px;color:#f8fafc;">${escapeText(opts.heading)}</h1>
    <p style="font-size:15px;color:#94a3b8;margin:0 0 28px;line-height:1.6;">${opts.intro}</p>
    <table style="width:100%;border-collapse:collapse;margin-bottom:28px;background:rgba(255,255,255,0.03);border-radius:10px;overflow:hidden;">
      <thead>
        <tr>
          <th style="padding:10px 12px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:0.05em;border-bottom:1px solid rgba(255,255,255,0.08);">Name</th>
          <th style="padding:10px 12px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:0.05em;border-bottom:1px solid rgba(255,255,255,0.08);">Email</th>
          <th style="padding:10px 12px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:0.05em;border-bottom:1px solid rgba(255,255,255,0.08);">Signed at</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    ${cta}
    <hr style="border:none;border-top:1px solid rgba(255,255,255,0.08);margin:28px 0 16px;" />
    <p style="font-size:11px;color:#475569;margin:0;">Powered by OneKit · E-Signatures</p>
  </div>
</body>
</html>`
}

interface PostTransactionalArgs {
  from_user_id: string
  org_id: string
  to_email: string
  to_name?: string
  subject: string
  html: string
  from_name?: string
  allow_fallback?: boolean
}

async function postTransactional(args: PostTransactionalArgs): Promise<void> {
  const url = `${SUPABASE_URL}/functions/v1/email-send`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'send_transactional_admin', ...args }),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      console.error(`postTransactional ${res.status} for ${args.to_email}: ${text.slice(0, 200)}`)
    }
  } catch (err) {
    console.error(`postTransactional fetch failed for ${args.to_email}:`, err)
  }
}

// ── Flatten signed PDF (server-side, on completion) ──────────────────────────

interface FlattenField {
  id: string
  field_type: string
  page: number
  x: number
  y: number
  width: number
  height: number
  value: string | null
}

async function flattenAndStoreSignedPdf(
  db: ReturnType<typeof supabase>,
  envelope: SignContext['envelope'],
  doc: SignContext['doc'],
): Promise<string | null> {
  // Pull the original PDF bytes via the service-role client.
  const { data: blob, error: dlErr } = await db.storage.from('sign-documents').download(doc.storage_path)
  if (dlErr || !blob) {
    console.warn('flatten: download original PDF failed', dlErr)
    return null
  }
  const originalBytes = new Uint8Array(await blob.arrayBuffer())

  // Pull every saved value for this document (across all signers).
  const { data: fieldRows, error: fldErr } = await db
    .from('sign_fields')
    .select('id, field_type, page, x, y, width, height, value')
    .eq('document_id', doc.id)
  if (fldErr) {
    console.warn('flatten: fetch sign_fields failed', fldErr)
    return null
  }
  const fields = (fieldRows ?? []) as FlattenField[]

  // Stamp using pdf-lib. Same coord math as the client-side helper:
  // top-left % → bottom-left points.
  const pdf = await PDFDocument.load(originalBytes)
  const helvetica = await pdf.embedFont(StandardFonts.Helvetica)
  const pages = pdf.getPages()

  for (const f of fields) {
    if (!f.value) continue
    const pageIndex = Math.max(0, Math.min(f.page - 1, pages.length - 1))
    const page = pages[pageIndex]
    if (!page) continue
    const pw = page.getWidth()
    const ph = page.getHeight()
    const xPt = (f.x / 100) * pw
    const widthPt = (f.width / 100) * pw
    const heightPt = (f.height / 100) * ph
    const yTopPt = (f.y / 100) * ph
    const yPt = ph - yTopPt - heightPt

    try {
      if (f.field_type === 'signature' && f.value.startsWith('data:image')) {
        const [, b64] = f.value.split(',', 2)
        if (!b64) continue
        const sigBytes = base64ToUint8Array(b64)
        const isJpeg = f.value.includes('image/jpeg')
        const img = isJpeg ? await pdf.embedJpg(sigBytes) : await pdf.embedPng(sigBytes)
        const scaled = img.scaleToFit(widthPt, heightPt)
        const drawX = xPt + (widthPt - scaled.width) / 2
        const drawY = yPt + (heightPt - scaled.height) / 2
        page.drawImage(img, { x: drawX, y: drawY, width: scaled.width, height: scaled.height })
      } else if (f.field_type === 'checkmark') {
        if (f.value === 'true' || f.value === '1' || f.value === 'on') {
          const cx = xPt + widthPt * 0.18
          const cy = yPt + heightPt * 0.45
          page.drawLine({
            start: { x: cx, y: cy },
            end: { x: xPt + widthPt * 0.42, y: yPt + heightPt * 0.18 },
            thickness: 1.6,
            color: rgb(0.07, 0.05, 0.02),
          })
          page.drawLine({
            start: { x: xPt + widthPt * 0.42, y: yPt + heightPt * 0.18 },
            end: { x: xPt + widthPt * 0.86, y: yPt + heightPt * 0.78 },
            thickness: 1.6,
            color: rgb(0.07, 0.05, 0.02),
          })
        }
      } else {
        const text = f.value.trim()
        if (!text) continue
        // Auto-shrink to fit width — a default 12% date_signed field stamped
        // with "May 6, 2026" at 14pt was wider than the box, producing the
        // "May 6, 2…" truncation seen in client testing.
        const maxWidth = Math.max(0, widthPt - 4)
        let targetSize = Math.min(heightPt * 0.7, 14)
        const minSize = 7
        while (targetSize > minSize && helvetica.widthOfTextAtSize(text, targetSize) > maxWidth) {
          targetSize -= 0.5
        }
        const fitText = truncateToFit(text, helvetica, targetSize, maxWidth)
        // Center the stamped text within the field box. The recipient's
        // input was rendered with text-align:center, so the final PDF must
        // match — left-aligned stamps look misaligned next to centered
        // sender-placed labels.
        const textWidth = helvetica.widthOfTextAtSize(fitText, targetSize)
        const drawX = xPt + Math.max(2, (widthPt - textWidth) / 2)
        page.drawText(fitText, {
          x: drawX,
          y: yPt + (heightPt - targetSize) / 2 + targetSize * 0.2,
          size: targetSize,
          font: helvetica,
          color: rgb(0.07, 0.05, 0.02),
        })
      }
    } catch (perFieldErr) {
      console.warn('flatten: per-field stamp failed', f.id, perFieldErr)
    }
  }

  // Flatten any AcroForm widgets baked into the original PDF so the signed
  // copy is fully non-interactive. Without this, recipients (or anyone with
  // the file) can still click the underlying form fields in Acrobat / Preview
  // and overwrite the stamped values, breaking document integrity.
  try {
    const form = pdf.getForm()
    form.flatten()
  } catch (flattenErr) {
    // PDFs with no AcroForm dictionary throw here; that's fine — there's
    // nothing to flatten.
    console.warn('flatten: form.flatten() skipped or failed', flattenErr)
  }

  const flatBytes = await pdf.save()

  // Persist alongside the original under the envelope owner's namespace, so
  // RLS scopes it to the same bucket policy as the original document.
  const path = `${envelope.user_id}/${envelope.id}/signed.pdf`
  const { error: upErr } = await db.storage.from('sign-documents').upload(path, flatBytes, {
    contentType: 'application/pdf',
    upsert: true,
  })
  if (upErr) {
    console.warn('flatten: upload signed PDF failed', upErr)
    return null
  }
  return path
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function truncateToFit(text: string, font: PDFFont, size: number, maxWidth: number): string {
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return text
  const ellipsis = '…'
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    const candidate = text.slice(0, mid) + ellipsis
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) lo = mid
    else hi = mid - 1
  }
  return text.slice(0, lo) + ellipsis
}

// ── HTML Templates ───────────────────────────────────────────────────────────

const SHELL_START = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"/>
<title>Sign Document · OneKit E-Signatures</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet"/>
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{height:100%}
body{font-family:'Inter',system-ui,sans-serif;color:#1a1816;background:#f4f1ec}

/* Static (success/error/already-signed) page styles */
.wrap{max-width:820px;margin:0 auto;padding:32px 20px 60px}
.card{background:#fff;border:1px solid #e8e5de;border-radius:18px;box-shadow:0 1px 4px rgba(0,0,0,0.04);padding:32px}
.center{text-align:center;padding:48px 24px}
.success-icon{width:64px;height:64px;border-radius:50%;background:#5b8a72;display:flex;align-items:center;justify-content:center;margin:0 auto 20px}
.error-icon{width:64px;height:64px;border-radius:50%;background:#a37070;display:flex;align-items:center;justify-content:center;margin:0 auto 20px}

/* Signing page layout */
.app{display:flex;flex-direction:column;height:100vh;overflow:hidden;background:#f4f1ec}
.topbar{display:flex;align-items:center;gap:14px;padding:12px 20px;background:#fff;border-bottom:1px solid #e8e5de;box-shadow:0 1px 0 rgba(0,0,0,0.02);z-index:5;flex-shrink:0}
.brand{display:flex;align-items:center;gap:10px}
.logo{width:32px;height:32px;border-radius:9px;background:linear-gradient(135deg,#e8843a,#d4691f);display:flex;align-items:center;justify-content:center;color:#fff}
.logo svg{width:16px;height:16px}
.brand-name{font-size:13px;font-weight:800;letter-spacing:-0.01em;color:#1a1816}
.divider{width:1px;height:22px;background:#e8e5de}
.topbar-title{font-size:13px;font-weight:700;color:#1a1816;letter-spacing:-0.01em;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.signing-as{display:flex;align-items:center;gap:8px;font-size:12px;color:#6d675f}
.signing-as strong{color:#1a1816;font-weight:700}
.signing-as .you-color{display:inline-block;width:10px;height:10px;border-radius:50%;background:#5b8a72}

.main{flex:1;display:flex;min-height:0;overflow:hidden}
.sidebar{width:240px;flex-shrink:0;background:#fff;border-right:1px solid #e8e5de;overflow-y:auto;padding:18px 16px;display:flex;flex-direction:column;gap:18px}
.sidebar h3{font-size:10px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:#9b958c;margin-bottom:8px}
.palette{display:flex;flex-direction:column;gap:4px}
.palette button{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid transparent;border-radius:10px;background:transparent;color:#4a453f;cursor:pointer;font-family:inherit;font-size:13px;font-weight:500;transition:all .12s;text-align:left}
.palette button:hover{background:#faf8f5;color:#1a1816}
.palette button.active{background:rgba(224,119,46,0.07);color:#c46521;border-color:rgba(224,119,46,0.14);font-weight:600}
.palette svg{width:15px;height:15px;flex-shrink:0}
.summary{display:flex;flex-direction:column;gap:6px;font-size:12px;color:#6d675f}
.summary-row{display:flex;align-items:center;gap:8px}
.summary-row .dot{width:8px;height:8px;border-radius:50%;flex-shrink:0}
/* Legend dots match the actual field colors so the recipient can tell at
   a glance which field on the PDF corresponds to which row. Sender fields
   are orange-dashed (.fld.sender), the recipient's own are sage-green
   (.fld.you), and other-recipient ghosts are gray-dashed (.fld.ghost). */
.summary-row .dot.sender{background:transparent;border:1.5px dashed #e0772e}
.summary-row .dot.you{background:#5b8a72}
.summary-row .dot.ghost{background:transparent;border:1px dashed #9b958c}
.summary-row .count{margin-left:auto;font-weight:700;color:#1a1816;font-size:11px;background:#f4f1ec;padding:1px 7px;border-radius:99px;min-width:22px;text-align:center}
.hint{padding:11px 12px;border-radius:10px;background:#faf8f5;border:1px solid #f0ece4;font-size:12px;color:#6d675f;line-height:1.5}
.hint strong{color:#1a1816;font-weight:700}

.canvas{flex:1;overflow-y:auto;background:#1a1c25;padding:36px 20px 120px;display:flex;flex-direction:column;align-items:center;gap:18px;cursor:crosshair}
.canvas.no-place{cursor:default}
.pdf-loading{color:rgba(255,255,255,0.55);font-size:13px;padding:80px 20px;text-align:center}
.pdf-page{position:relative;background:#fff;box-shadow:0 4px 20px rgba(0,0,0,0.3);border-radius:4px;overflow:visible;max-width:100%}
.pdf-page canvas.pdf-canvas{display:block;width:100%;height:auto;border-radius:4px}
.page-tag{position:absolute;bottom:-22px;right:0;font-size:11px;color:rgba(255,255,255,0.4);font-weight:600;pointer-events:none}

/* Field overlays — shared base */
.fld{position:absolute;border-radius:4px;display:flex;align-items:center;justify-content:center;font-family:inherit;transition:box-shadow .12s,background .12s}
.fld input,.fld textarea{width:100%;height:100%;border:none;background:transparent;font-family:inherit;font-size:12px;padding:2px 6px;outline:none;color:#1a1816;text-align:center}
.fld input::placeholder{color:#b4b6c0;font-style:italic}
.fld .fld-label{position:absolute;top:-18px;left:0;font-size:9px;font-weight:800;text-transform:uppercase;letter-spacing:0.04em;white-space:nowrap;pointer-events:none}

/* Sender-placed fields (orange dashed; recipient fills but does not move) */
.fld.sender{border:2px dashed #e0772e;background:rgba(224,119,46,0.08);cursor:text}
.fld.sender:hover,.fld.sender:focus-within{background:rgba(224,119,46,0.13);border-color:#c45d1a;box-shadow:0 0 0 3px rgba(224,119,46,0.08)}
.fld.sender .fld-label{color:#c45d1a}

/* Auto-stamped sender fields (initials / full_name pre-filled from the
   recipient's name on file). Read-only, distinct sealed look so it's
   obvious the value is locked rather than user-fillable. */
.fld.sender.auto-stamp{border-style:solid;border-color:#9b958c;background:rgba(155,149,140,0.10);cursor:not-allowed}
.fld.sender.auto-stamp:hover{background:rgba(155,149,140,0.14);border-color:#7d7870;box-shadow:none}
.fld.sender.auto-stamp .fld-label{color:#6d675f}
.fld-stamp{width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;color:#3d3934;letter-spacing:0.01em;padding:2px 22px 2px 6px;text-align:center;line-height:1.1;user-select:none;pointer-events:none;font-family:'Inter',system-ui,sans-serif}
.fld-lock{position:absolute;top:50%;right:4px;transform:translateY(-50%);width:14px;height:14px;color:#9b958c;pointer-events:auto;display:flex;align-items:center;justify-content:center}
.fld-lock svg{width:11px;height:11px}

/* Ghost overlays: other recipients' field positions. Non-interactive — the
   current recipient can see where someone else needs to sign without
   touching it. Z-index is lower than own fields so click-throughs land on
   the PDF for self-placement. */
.fld.ghost{border:1px dashed rgba(155,149,140,0.65);background:rgba(155,149,140,0.06);pointer-events:none;z-index:1}
.fld.ghost .ghost-label{color:#7d7870;background:rgba(255,255,255,0.85);padding:1px 5px;border-radius:3px;font-weight:700}

/* Recipient-placed fields (sage solid; movable + resizable + deletable) */
.fld.sender,.fld.you,.fld.sender.auto-stamp{z-index:2}
.fld.you{border:2px solid #5b8a72;background:rgba(91,138,114,0.10);cursor:text}
.fld.you:hover,.fld.you:focus-within{background:rgba(91,138,114,0.16);box-shadow:0 0 0 3px rgba(91,138,114,0.10)}
.fld.you .fld-label{color:#3f6451}
.fld .grip{position:absolute;top:-10px;left:-10px;width:18px;height:18px;border-radius:50%;background:#5b8a72;color:#fff;display:none;align-items:center;justify-content:center;cursor:move;box-shadow:0 2px 6px rgba(0,0,0,0.2);user-select:none}
.fld .grip svg{width:10px;height:10px}
.fld .del{position:absolute;top:-10px;right:-10px;width:18px;height:18px;border-radius:50%;background:#a37070;color:#fff;display:none;align-items:center;justify-content:center;cursor:pointer;border:none;box-shadow:0 2px 6px rgba(0,0,0,0.2)}
.fld .del svg{width:10px;height:10px}
.fld .resize{position:absolute;right:-3px;bottom:-3px;width:10px;height:10px;background:#fff;border:2px solid #5b8a72;border-radius:2px;cursor:nwse-resize;display:none}
.fld.you:hover .grip,.fld.you:hover .del,.fld.you:hover .resize,.fld.you.dragging .grip,.fld.you.dragging .del,.fld.you.resizing .grip,.fld.you.resizing .del{display:flex}

/* Signature thumbnail (inline preview inside the field overlay).
   The overlay itself is the click target — pointer:none on the children so
   the overlay's click listener owns interactions. */
.sig-thumb{width:100%;height:100%;display:flex;align-items:center;justify-content:center;cursor:pointer;pointer-events:none;font-size:11px;color:#b4b6c0;font-weight:500;font-style:italic;text-align:center;padding:4px;line-height:1.2}
.sig-thumb img{max-width:100%;max-height:100%;object-fit:contain;display:block}
.fld.sig-empty .sig-thumb{font-style:italic}
.fld.sig-filled{cursor:pointer}
.check-box{width:18px;height:18px;accent-color:#e0772e;cursor:pointer}
.fld.you .check-box{accent-color:#5b8a72}

/* Signature modal — shared across every signature field, only one open at a time. */
.sig-modal{position:fixed;inset:0;background:rgba(15,17,24,0.74);backdrop-filter:blur(3px);display:none;align-items:center;justify-content:center;z-index:50;padding:20px}
.sig-modal.open{display:flex}
.sig-modal-card{background:#fff;border-radius:18px;box-shadow:0 24px 60px rgba(0,0,0,0.4);padding:22px;width:min(720px,90vw);max-height:90vh;display:flex;flex-direction:column;gap:14px}
.sig-modal-head{display:flex;flex-direction:column;gap:4px}
.sig-modal-title{font-size:16px;font-weight:800;color:#1a1816;letter-spacing:-0.01em}
.sig-modal-sub{font-size:12px;color:#6d675f}
.sig-pad-wrap{position:relative;width:100%;height:min(280px,60vh);border-radius:12px;border:2px dashed #d7d3cb;background:#faf8f5;overflow:hidden}
.sig-pad-wrap.has-stroke{border-color:#5b8a72;background:#fff}
.sig-pad{width:100%;height:100%;cursor:crosshair;touch-action:none;display:block}
.sig-pad-hint{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;font-size:13px;color:#b4b6c0;font-weight:500;font-style:italic}
.sig-pad-hint.hidden{display:none}
.sig-modal-actions{display:flex;align-items:center;gap:10px;justify-content:flex-end}
.sig-btn{padding:9px 16px;border-radius:10px;font-family:inherit;font-size:13px;font-weight:700;cursor:pointer;border:1px solid transparent;transition:background .12s,color .12s}
.sig-btn-clear{background:transparent;color:#6d675f;border-color:#e8e5de;margin-right:auto}
.sig-btn-clear:hover{background:#faf8f5;color:#1a1816}
.sig-btn-cancel{background:transparent;color:#6d675f}
.sig-btn-cancel:hover{color:#1a1816}
.sig-btn-save{background:linear-gradient(135deg,#5b8a72,#3f6451);color:#fff;box-shadow:0 6px 16px rgba(91,138,114,0.28)}
.sig-btn-save:disabled{opacity:0.45;cursor:not-allowed;box-shadow:none;background:linear-gradient(135deg,#b8b3aa,#9b958c)}

/* Floating Finish button (bottom-middle). env(safe-area-inset-bottom)
   keeps it clear of the iOS home indicator on notched devices; falls
   back to a plain 24px on non-notched displays. */
.finish-bar{position:fixed;bottom:calc(24px + env(safe-area-inset-bottom,0px));left:50%;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;gap:8px;z-index:20}
.btn-finish{display:flex;align-items:center;gap:10px;padding:14px 32px;border:none;border-radius:999px;font-family:inherit;font-size:14px;font-weight:800;color:#fff;background:linear-gradient(135deg,#e8843a,#d4691f);cursor:pointer;box-shadow:0 8px 28px rgba(224,119,46,0.32),0 2px 6px rgba(0,0,0,0.12);transition:transform .15s,box-shadow .15s,opacity .15s}
.btn-finish:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 10px 32px rgba(224,119,46,0.4),0 3px 8px rgba(0,0,0,0.14)}
.btn-finish:disabled{opacity:0.45;cursor:not-allowed;background:linear-gradient(135deg,#b8b3aa,#9b958c);box-shadow:0 4px 14px rgba(0,0,0,0.12)}
.btn-finish svg{width:16px;height:16px}
.submit-status{font-size:12px;font-weight:600;background:#fff;padding:6px 12px;border-radius:99px;border:1px solid #e8e5de;box-shadow:0 2px 8px rgba(0,0,0,0.06)}
.submit-status.error{color:#a37070;border-color:rgba(160,80,80,0.3)}

/* Mobile signing layout — the desktop sidebar dominated the small
   viewport so we strip it down to a compact horizontal legend strip
   above the PDF and hide everything recipients don't typically need. */
@media (max-width:760px){
  .main{flex-direction:column}
  .topbar{padding:10px 14px;gap:10px}
  .topbar-title{font-size:12px}
  .signing-as{font-size:11px}
  .sidebar{width:100%;border-right:none;border-bottom:1px solid #e8e5de;padding:10px 14px;flex-direction:row;flex-wrap:wrap;align-items:center;gap:10px;overflow:visible}
  /* Field palette is desktop-only: recipients almost never need to
     add their own fields on mobile, and showing 6 button rows pushes
     the PDF below the fold. */
  .sidebar > section:first-child{display:none}
  .sidebar h3{display:none}
  .summary{flex-direction:row;flex-wrap:wrap;gap:8px 14px;font-size:11px;flex:1;min-width:0}
  .summary-row{gap:5px}
  .summary-row .count{padding:0 6px;font-size:10px;min-width:18px}
  .hint{font-size:11px;padding:8px 10px;line-height:1.35;flex-basis:100%;order:99}
  .canvas{padding:14px 10px calc(110px + env(safe-area-inset-bottom,0px));overflow-x:auto}
  .pdf-page{width:100% !important;max-width:100%}
  .pdf-page canvas.pdf-canvas{width:100%;height:auto}
  .page-tag{bottom:-18px;font-size:10px}
  /* Signature modal: slightly more padding-conservative on mobile so
     the pad fills the available width. */
  .sig-modal{padding:12px}
  .sig-modal-card{padding:16px;gap:12px;border-radius:14px}
  .sig-modal-title{font-size:15px}
  .sig-pad-wrap{height:min(50vh,260px)}
  /* Finish button stays clear of the safe area; bump font for thumb tap. */
  .btn-finish{padding:13px 26px;font-size:14px}
}
</style></head><body>`

const SHELL_END = `</body></html>`

const FOOTER_STATIC = `<div style="text-align:center;margin-top:32px;font-size:11px;color:#a0a2ab">Powered by OneKit · E-Signatures</div></div></div>`

function errorPage(msg: string): string {
  return `${SHELL_START}<div class="wrap"><div class="card center">
    <div class="error-icon"><svg width="28" height="28" fill="none" stroke="#fff" stroke-width="2.5" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></div>
    <h1 style="font-size:22px;font-weight:800;margin-bottom:8px">${escapeHtml(msg)}</h1>
    <p style="font-size:14px;color:#6d675f">If you believe this is an error, contact the sender.</p>
  ${FOOTER_STATIC}${SHELL_END}`
}

function alreadySignedPage(name: string): string {
  return `${SHELL_START}<div class="wrap"><div class="card center">
    <div class="success-icon"><svg width="28" height="28" fill="none" stroke="#fff" stroke-width="2.5" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg></div>
    <h1 style="font-size:22px;font-weight:800;margin-bottom:8px">Already Signed</h1>
    <p style="font-size:14px;color:#6d675f">${escapeHtml(name)}, you have already signed this document.</p>
  ${FOOTER_STATIC}${SHELL_END}`
}

function successPage(name: string, title: string): string {
  return `${SHELL_START}<div class="wrap"><div class="card center">
    <div class="success-icon"><svg width="28" height="28" fill="none" stroke="#fff" stroke-width="2.5" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg></div>
    <h1 style="font-size:22px;font-weight:800;margin-bottom:8px">Document Signed</h1>
    <p style="font-size:14px;color:#6d675f;margin-bottom:4px">${escapeHtml(name)}, you have successfully signed <strong>"${escapeHtml(title)}"</strong>.</p>
    <p style="font-size:13px;color:#9b958c;margin-top:12px">You may close this tab. A copy will be available once all parties have signed.</p>
  ${FOOTER_STATIC}${SHELL_END}`
}

// Minimal HTML-escape so envelope title / message / recipient name can't inject markup.
function escapeHtml(s: string | null | undefined): string {
  if (!s) return ''
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// ── The signing page (the meat of Phase 3) ───────────────────────────────────

function signingPage(
  env: SignContext['envelope'],
  rec: SignContext['recipient'],
  fields: SignContext['fields'],
  roster: SignContext['roster'],
  pdfUrl: string,
  token: string,
): string {
  // Strip `value` from any field that does not belong to the current
  // recipient before we serialize: ghost overlays render positions and
  // types only, never the actual value another recipient has stamped or
  // typed. This is the trust boundary for the widened SELECT in loadContext.
  const safeFields = fields.map(f => f.recipient_id === rec.id ? f : { ...f, value: null })
  const fieldsJson = JSON.stringify(safeFields)
  const recipientIdJson = JSON.stringify(rec.id)
  const rosterJson = JSON.stringify(roster)
  return `${SHELL_START}
<div class="app">
  <header class="topbar">
    <div class="brand">
      <div class="logo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg></div>
      <span class="brand-name">E-Signatures</span>
    </div>
    <div class="divider"></div>
    <div class="topbar-title">${escapeHtml(env.title)}</div>
    <div class="signing-as"><span class="you-color"></span> Signing as <strong>${escapeHtml(rec.name)}</strong></div>
  </header>

  <main class="main">
    <aside class="sidebar">
      <section>
        <h3>Field type</h3>
        <div class="palette" id="palette">
          <button data-type="signature"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/><path d="M2 2l7.586 7.586"/></svg>Signature</button>
          <button data-type="date_signed"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>Date Signed</button>
          <button data-type="textbox"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="17" y1="10" x2="3" y2="10"/><line x1="21" y1="6" x2="3" y2="6"/><line x1="21" y1="14" x2="3" y2="14"/><line x1="17" y1="18" x2="3" y2="18"/></svg>Textbox</button>
          <button data-type="checkmark"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>Checkmark</button>
        </div>
      </section>

      <section>
        <h3>Fields</h3>
        <div class="summary">
          <div class="summary-row"><span class="dot sender"></span>Pre-placed by sender<span class="count" id="count-sender">0</span></div>
          <div class="summary-row"><span class="dot you"></span>Placed by you<span class="count" id="count-you">0</span></div>
          <div class="summary-row ghost-row" id="ghost-row" style="display:none"><span class="dot ghost"></span>Other signers<span class="count" id="count-ghost">0</span></div>
        </div>
      </section>

      <div class="hint">
        <strong>Click on the PDF</strong> to place a field for yourself, or click an existing field to fill it. When you've added or filled at least one field, the <strong>Finish Signing</strong> button at the bottom will activate.
      </div>
    </aside>

    <section class="canvas" id="pdf-container">
      <div class="pdf-loading">Loading document…</div>
    </section>
  </main>

  <div class="finish-bar">
    <p id="submit-status" class="submit-status" style="display:none"></p>
    <button id="btn-finish" class="btn-finish" disabled type="button">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
      Finish Signing
    </button>
  </div>

  <!-- Shared signature modal — opens when a signature field is clicked. -->
  <div id="sig-modal" class="sig-modal" role="dialog" aria-modal="true" aria-hidden="true">
    <div class="sig-modal-card">
      <div class="sig-modal-head">
        <div class="sig-modal-title">Draw your signature</div>
        <div class="sig-modal-sub">Use your mouse, trackpad, or finger. Click Save when you're done.</div>
      </div>
      <div id="sig-pad-wrap" class="sig-pad-wrap">
        <canvas id="sig-pad" class="sig-pad"></canvas>
        <div id="sig-pad-hint" class="sig-pad-hint">Sign here</div>
      </div>
      <div class="sig-modal-actions">
        <button id="sig-btn-clear" type="button" class="sig-btn sig-btn-clear">Clear</button>
        <button id="sig-btn-cancel" type="button" class="sig-btn sig-btn-cancel">Cancel</button>
        <button id="sig-btn-save" type="button" class="sig-btn sig-btn-save" disabled>Save signature</button>
      </div>
    </div>
  </div>
</div>

<script type="module">
import * as pdfjsLib from 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.worker.min.mjs';

// ── Constants ──────────────────────────────────────────────────────────────
const TOKEN = ${JSON.stringify(token)};
const PDF_URL = ${JSON.stringify(pdfUrl)};
const MY_RECIPIENT_ID = ${recipientIdJson};
const ROSTER = ${rosterJson};
const ROSTER_BY_ID = Object.fromEntries(ROSTER.map(r => [r.id, r]));
// Fields assigned to the current recipient — interactive, fillable.
const SENDER_FIELDS = ${fieldsJson}.filter(f => !f.placed_by_recipient && f.recipient_id === MY_RECIPIENT_ID);
// Fields assigned to OTHER recipients — rendered as non-interactive ghost
// overlays so the current recipient can see who else needs to sign where,
// without ever placing one of their own fields on top of someone else's.
// Values are intentionally never sent for these (only positions + types).
const GHOST_FIELDS = ${fieldsJson}.filter(f => !f.placed_by_recipient && f.recipient_id !== MY_RECIPIENT_ID);
// Note: any fields where placed_by_recipient is true are treated as already-existing
// recipient-placed fields. In normal flow that's empty (since we only insert on submit),
// but if the recipient reloads after a partial save it'd surface. We render them as
// "you"-style but read-only on geometry until submit, so the UI stays consistent.

const FIELD_TYPES = {
  signature:   { label: 'Signature',   defaultW: 18, defaultH: 6   },
  initials:    { label: 'Initials',    defaultW: 8,  defaultH: 5   },
  full_name:   { label: 'Full Name',   defaultW: 16, defaultH: 5   },
  date_signed: { label: 'Date Signed', defaultW: 12, defaultH: 5   },
  textbox:     { label: 'Textbox',     defaultW: 20, defaultH: 5   },
  checkmark:   { label: 'Checkmark',   defaultW: 4,  defaultH: 2.5 },
};

// ── State ──────────────────────────────────────────────────────────────────
let selectedType = 'signature';
const fieldValues = {};      // map: fieldId -> string value (for sender-placed AND recipient-placed)
const recipientPlaced = [];  // array of { id, field_type, page, x, y, width, height, value }
const pageEls = {};          // map: pageIndex (0-based) -> the .pdf-page DOM element
const fieldEls = {};         // map: fieldId -> overlay DOM element
let suppressClickUntil = 0;  // timestamp guard so a drag/resize end doesn't trigger placement

// Pre-existing recipient-placed (rare: only surfaces on a partial-save reload —
// not currently produced by this flow but the seed below makes us future-proof).
// Scoped to the CURRENT recipient so we never restore another signer's draft.
const PRE_PLACED = ${fieldsJson}.filter(f => !!f.placed_by_recipient && f.recipient_id === MY_RECIPIENT_ID);
for (const f of PRE_PLACED) {
  recipientPlaced.push({
    id: f.id, field_type: f.field_type, page: f.page,
    x: f.x, y: f.y, width: f.width, height: f.height,
    value: f.value || null,
  });
}

// ── Palette wiring ─────────────────────────────────────────────────────────
const paletteRoot = document.getElementById('palette');
function setSelectedType(t) {
  selectedType = t;
  for (const btn of paletteRoot.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.type === t);
  }
}
for (const btn of paletteRoot.querySelectorAll('button')) {
  btn.addEventListener('click', () => setSelectedType(btn.dataset.type));
}
setSelectedType('signature');

// ── PDF render ─────────────────────────────────────────────────────────────
async function init() {
  const container = document.getElementById('pdf-container');
  let pdf;
  try {
    const pdfResp = await fetch(PDF_URL);
    if (!pdfResp.ok) throw new Error('PDF fetch ' + pdfResp.status);
    const buf = new Uint8Array(await pdfResp.arrayBuffer());
    pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  } catch (err) {
    console.error('PDF load failed:', err);
    container.innerHTML = '<div class="pdf-loading" style="color:#e9c0c0">Failed to load document. Please refresh the page or contact the sender.</div>';
    return;
  }

  container.innerHTML = '';

  // Compute a viewport-aware render scale so mobile devices don't render a
  // 918px-wide page into a 366px viewport (forcing horizontal scroll and
  // a blurry visual). Desktop keeps the original 1.5x sharpness; phones
  // get just enough scale to fill the available width without overflow.
  function computeScale(page) {
    const baseVp = page.getViewport({ scale: 1 });
    const available = Math.max(280, container.clientWidth - 24);  // padding allowance
    return Math.min(1.5, available / baseVp.width);
  }

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const scale = computeScale(page);
    const vp = page.getViewport({ scale });

    const pageDiv = document.createElement('div');
    pageDiv.className = 'pdf-page';
    pageDiv.style.width = vp.width + 'px';
    pageDiv.dataset.pageIndex = String(i - 1);
    pageEls[i - 1] = pageDiv;

    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-canvas';
    canvas.width = vp.width;
    canvas.height = vp.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    pageDiv.appendChild(canvas);

    // Click anywhere on this page (not on an existing field) to place a new field for self.
    pageDiv.addEventListener('click', (e) => {
      if (Date.now() < suppressClickUntil) return;  // just finished a drag/resize
      if (e.target.closest('.fld')) return;          // ignore clicks on existing fields
      const rect = pageDiv.getBoundingClientRect();
      const xPct = ((e.clientX - rect.left) / rect.width) * 100;
      const yPct = ((e.clientY - rect.top) / rect.height) * 100;
      addRecipientField(i, xPct, yPct);
    });

    // Page tag bottom-right ("Page n / N")
    const tag = document.createElement('div');
    tag.className = 'page-tag';
    tag.textContent = 'Page ' + i + ' / ' + pdf.numPages;
    pageDiv.appendChild(tag);

    // Render OTHER recipients' fields first as ghost overlays. Painted below
    // the current recipient's own fields so anything they need to interact
    // with always wins the click.
    const ghostsThisPage = GHOST_FIELDS.filter(f => f.page === i);
    for (const f of ghostsThisPage) renderGhostOverlay(f);

    // Render sender-placed fields for this page.
    const pageFields = SENDER_FIELDS.filter(f => f.page === i);
    for (const f of pageFields) renderFieldOverlay(f, false);

    // Render any pre-existing recipient-placed fields for this page.
    const myFields = recipientPlaced.filter(f => f.page === i);
    for (const f of myFields) renderFieldOverlay(f, true);

    container.appendChild(pageDiv);
  }

  updateSummary();
  checkReady();
}

// ── Field overlay rendering ────────────────────────────────────────────────
function renderFieldOverlay(f, isRecipient) {
  const pageDiv = pageEls[f.page - 1];
  if (!pageDiv) return;

  const overlay = document.createElement('div');
  overlay.className = 'fld ' + (isRecipient ? 'you' : 'sender');
  overlay.style.left = f.x + '%';
  overlay.style.top = f.y + '%';
  overlay.style.width = f.width + '%';
  overlay.style.height = f.height + '%';
  overlay.dataset.fieldId = f.id;
  fieldEls[f.id] = overlay;

  const label = document.createElement('div');
  label.className = 'fld-label';
  label.textContent = (FIELD_TYPES[f.field_type]?.label || f.field_type).replace(/_/g, ' ');
  overlay.appendChild(label);

  // Field-type body
  if (f.field_type === 'signature') {
    renderSignatureBody(overlay, f);
  } else if (f.field_type === 'checkmark') {
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'check-box';
    if (f.value === 'true') cb.checked = true;
    cb.addEventListener('change', () => {
      fieldValues[f.id] = cb.checked ? 'true' : '';
      if (isRecipient) {
        const r = recipientPlaced.find(x => x.id === f.id);
        if (r) r.value = fieldValues[f.id];
      }
      checkReady();
    });
    overlay.appendChild(cb);
  } else if (f.field_type === 'date_signed') {
    // Auto-filled with the signing date and read-only. Render it with the
    // same sealed stamp + lock badge as initials / full_name so all three
    // auto fields read consistently as "filled automatically, not editable"
    // (previously a bare read-only input with no lock, which looked
    // inconsistent next to the locked initials / full_name fields).
    const dateVal = f.value || new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
    overlay.classList.add('auto-stamp');
    const stamp = document.createElement('div');
    stamp.className = 'fld-stamp';
    stamp.textContent = dateVal;
    stamp.title = 'Filled automatically with the date you sign.';
    overlay.appendChild(stamp);
    const lockBadge = document.createElement('span');
    lockBadge.className = 'fld-lock';
    lockBadge.title = 'This field is filled automatically and cannot be edited.';
    lockBadge.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
    overlay.appendChild(lockBadge);
    fieldValues[f.id] = dateVal;
    if (isRecipient) {
      const r = recipientPlaced.find(x => x.id === f.id);
      if (r) r.value = dateVal;
    }
  } else if ((f.field_type === 'full_name' || f.field_type === 'initials') && f.value && !isRecipient) {
    // Auto-stamped sender-placed field. The sender chose to attribute the
    // recipient's name/initials to this slot, so we render a sealed, read-only
    // stamp instead of an editable input. Cannot be cleared by the recipient.
    overlay.classList.add('auto-stamp');
    const stamp = document.createElement('div');
    stamp.className = 'fld-stamp';
    stamp.textContent = f.value;
    stamp.title = 'Auto-filled from your name on file.';
    overlay.appendChild(stamp);
    const lockBadge = document.createElement('span');
    lockBadge.className = 'fld-lock';
    lockBadge.title = 'This field is filled automatically and cannot be edited.';
    lockBadge.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
    overlay.appendChild(lockBadge);
    fieldValues[f.id] = f.value;
  } else {
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.placeholder = f.field_type === 'full_name' ? 'Your full name'
                    : f.field_type === 'initials' ? 'Initials'
                    : 'Type here';
    if (f.value) { inp.value = f.value; fieldValues[f.id] = f.value; }
    inp.addEventListener('input', () => {
      fieldValues[f.id] = inp.value;
      if (isRecipient) {
        const r = recipientPlaced.find(x => x.id === f.id);
        if (r) r.value = inp.value;
      }
      checkReady();
    });
    overlay.appendChild(inp);
  }

  // Recipient-only affordances: drag grip (top-left), delete (top-right), resize (bottom-right).
  if (isRecipient) {
    const grip = document.createElement('div');
    grip.className = 'grip';
    grip.title = 'Drag to move';
    grip.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="6" r="0.5"/><circle cx="9" cy="12" r="0.5"/><circle cx="9" cy="18" r="0.5"/><circle cx="15" cy="6" r="0.5"/><circle cx="15" cy="12" r="0.5"/><circle cx="15" cy="18" r="0.5"/></svg>';
    grip.addEventListener('mousedown', (e) => startDrag(e, f.id));
    grip.addEventListener('touchstart', (e) => startDrag(e, f.id), { passive: false });
    overlay.appendChild(grip);

    const del = document.createElement('button');
    del.className = 'del';
    del.type = 'button';
    del.title = 'Remove field';
    del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    del.addEventListener('click', (e) => { e.stopPropagation(); deleteRecipientField(f.id); });
    overlay.appendChild(del);

    const handle = document.createElement('div');
    handle.className = 'resize';
    handle.title = 'Drag to resize';
    handle.addEventListener('mousedown', (e) => startResize(e, f.id));
    handle.addEventListener('touchstart', (e) => startResize(e, f.id), { passive: false });
    overlay.appendChild(handle);
  }

  // Stop bubbling so a click on the field doesn't trigger placement on the page.
  overlay.addEventListener('click', (e) => e.stopPropagation());

  pageDiv.appendChild(overlay);
}

// ── Ghost overlays: positions of OTHER recipients' fields ──────────────────
// Rendered as a soft dashed footprint so the current recipient understands
// where someone else needs to sign and won't accidentally drop one of their
// own fields on top. Pointer-events are disabled so clicking through still
// hits the underlying PDF for self-placement.
function renderGhostOverlay(f) {
  const pageDiv = pageEls[f.page - 1];
  if (!pageDiv) return;

  const owner = ROSTER_BY_ID[f.recipient_id];
  const ownerName = owner && owner.name ? owner.name : 'Another signer';
  const ownerFirst = ownerName.split(' ')[0] || ownerName;
  const typeLabel = (FIELD_TYPES[f.field_type]?.label || f.field_type).replace(/_/g, ' ');

  const overlay = document.createElement('div');
  overlay.className = 'fld ghost';
  overlay.style.left = f.x + '%';
  overlay.style.top = f.y + '%';
  overlay.style.width = f.width + '%';
  overlay.style.height = f.height + '%';
  overlay.title = ownerName + ' · ' + typeLabel;

  const label = document.createElement('div');
  label.className = 'fld-label ghost-label';
  label.textContent = ownerFirst + ' · ' + typeLabel;
  overlay.appendChild(label);

  pageDiv.appendChild(overlay);
}

// ── Signature field body (click-to-open modal) ────────────────────────────
//
// The signature box itself is a thumbnail / placeholder; the actual signing
// surface is a shared modal pad opened via openSignatureModal(). This solves
// two problems with the previous inline canvas:
//   (1) The inline canvas was tiny (300×60) and hard to use, especially on
//       trackpads/phones — the modal gives the recipient a much larger
//       drawing area regardless of how small the placed field is.
//   (2) The captured PNG used to inherit the field's aspect ratio. Tall or
//       narrow fields produced extreme aspect ratios that pdf-lib's
//       scaleToFit would shrink to a fraction of the field area on the
//       final stamped PDF. We now trim the captured canvas to the tight
//       drawn-strokes bounding box, so the stored PNG's aspect ratio always
//       matches the actual signature — scaleToFit then fills as much of the
//       target box as the signature naturally allows.
function renderSignatureBody(overlay, f) {
  const isRecipientField = overlay.classList.contains('you');
  const thumb = document.createElement('div');
  thumb.className = 'sig-thumb';
  overlay.appendChild(thumb);

  // Render either the saved PNG or a "Click to sign" placeholder.
  function refreshThumb() {
    thumb.innerHTML = '';
    const v = fieldValues[f.id];
    if (v && typeof v === 'string' && v.startsWith('data:image')) {
      const img = document.createElement('img');
      img.alt = 'Signature';
      img.src = v;
      thumb.appendChild(img);
      overlay.classList.remove('sig-empty');
      overlay.classList.add('sig-filled');
    } else {
      thumb.textContent = 'Click to sign';
      overlay.classList.add('sig-empty');
      overlay.classList.remove('sig-filled');
    }
  }

  // Restore previously-saved signature (e.g. from a partial-save reload).
  if (f.value && typeof f.value === 'string' && f.value.startsWith('data:image')) {
    fieldValues[f.id] = f.value;
  }
  refreshThumb();

  // Clicking anywhere on the field overlay opens the modal. We intercept
  // before the recipient-affordance child elements (grip / del / resize)
  // since those have their own stopPropagation handlers, so a click on
  // those won't reach here — exactly what we want.
  overlay.addEventListener('click', (e) => {
    // Ignore clicks that originated from drag/resize affordances; they
    // already stop propagation so this is just defence.
    if (Date.now() < suppressClickUntil) return;
    e.stopPropagation();
    openSignatureModal({
      initialValue: fieldValues[f.id] || null,
      onSave(dataUrl) {
        fieldValues[f.id] = dataUrl;
        if (isRecipientField) {
          const r = recipientPlaced.find(x => x.id === f.id);
          if (r) r.value = dataUrl;
        }
        refreshThumb();
        checkReady();
      },
      onClear() {
        delete fieldValues[f.id];
        if (isRecipientField) {
          const r = recipientPlaced.find(x => x.id === f.id);
          if (r) r.value = null;
        }
        refreshThumb();
        checkReady();
      },
    });
  });
}

// ── Shared signature modal ─────────────────────────────────────────────────
//
// Single modal element shared across every signature field on the page —
// only one signature is ever being captured at a time. openSignatureModal()
// wires up the canvas and Save/Clear/Cancel buttons against the supplied
// callbacks for the field that opened it.
const SIG_MODAL = {
  root: /** @type {HTMLElement} */ (document.getElementById('sig-modal')),
  padWrap: /** @type {HTMLElement} */ (document.getElementById('sig-pad-wrap')),
  pad: /** @type {HTMLCanvasElement} */ (document.getElementById('sig-pad')),
  hint: /** @type {HTMLElement} */ (document.getElementById('sig-pad-hint')),
  btnClear: /** @type {HTMLButtonElement} */ (document.getElementById('sig-btn-clear')),
  btnCancel: /** @type {HTMLButtonElement} */ (document.getElementById('sig-btn-cancel')),
  btnSave: /** @type {HTMLButtonElement} */ (document.getElementById('sig-btn-save')),
  ctx: null,
  // Per-open transient state.
  hasDrawn: false,
  drawing: false,
  callbacks: null,
  // Tracked stroke paths for proportional re-rendering on save. Each entry is
  // an array of {x, y} points in canvas pixel coordinates. We keep this in
  // addition to the live raster so the saved PNG's stroke thickness can be
  // proportional to the user's bounding box (rather than fixed in pixels) —
  // this prevents the "second signer's strokes look thinner" bug caused by
  // pdf-lib's scaleToFit shrinking different bitmap-stroke ratios differently.
  strokes: [],
};

function sigApplyStrokeStyle() {
  const ctx = SIG_MODAL.ctx;
  if (!ctx) return;
  ctx.strokeStyle = '#1a1816';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // Stroke is sized so the trimmed signature, after pdf-lib's scaleToFit
  // shrinks it into a small field box, still reads as a confident pen
  // stroke on the final PDF (~1.5–2pt at typical field widths). Earlier
  // 2*dpr reads as fine pencil and gets near-invisible after downscale,
  // which is what the recipient's "too skinny" feedback was about.
  // Mobile devices have higher DPRs (3x on most modern iPhones) — at 5×3
  // = 15 physical pixels the stroke survives the downscale, but on a
  // small signing field it can read as too heavy AND get visually
  // crushed. Bumping the multiplier slightly on small viewports gives a
  // visibly bolder stroke that holds up after the trim+scale roundtrip.
  const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
  const isSmallViewport = window.innerWidth < 760;
  ctx.lineWidth = (isSmallViewport ? 6.5 : 5) * dpr;
}

function sigResyncSize() {
  const pad = SIG_MODAL.pad;
  if (!pad) return;
  const r = pad.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return;
  const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
  const targetW = Math.round(r.width * dpr);
  const targetH = Math.round(r.height * dpr);
  if (pad.width === targetW && pad.height === targetH) return;
  pad.width = targetW;
  pad.height = targetH;
  SIG_MODAL.ctx = pad.getContext('2d');
  sigApplyStrokeStyle();
}

function sigSetHasDrawn(v) {
  SIG_MODAL.hasDrawn = v;
  SIG_MODAL.btnSave.disabled = !v;
  SIG_MODAL.padWrap.classList.toggle('has-stroke', v);
  SIG_MODAL.hint.classList.toggle('hidden', v);
}

function sigGetPos(e) {
  const pad = SIG_MODAL.pad;
  const r = pad.getBoundingClientRect();
  const sx = pad.width / r.width;
  const sy = pad.height / r.height;
  const cx = e.touches ? e.touches[0].clientX : e.clientX;
  const cy = e.touches ? e.touches[0].clientY : e.clientY;
  return { x: (cx - r.left) * sx, y: (cy - r.top) * sy };
}

function sigDown(e) {
  e.stopPropagation();
  if (e.preventDefault) e.preventDefault();
  sigResyncSize();
  if (!SIG_MODAL.ctx) return;
  SIG_MODAL.drawing = true;
  const p = sigGetPos(e);
  SIG_MODAL.ctx.beginPath();
  SIG_MODAL.ctx.moveTo(p.x, p.y);
  // Start a new stroke path for proportional re-rendering on save.
  SIG_MODAL.strokes.push([{ x: p.x, y: p.y }]);
}

function sigMove(e) {
  if (!SIG_MODAL.drawing || !SIG_MODAL.ctx) return;
  if (e.preventDefault) e.preventDefault();
  sigSetHasDrawn(true);
  const p = sigGetPos(e);
  SIG_MODAL.ctx.lineTo(p.x, p.y);
  SIG_MODAL.ctx.stroke();
  const cur = SIG_MODAL.strokes[SIG_MODAL.strokes.length - 1];
  if (cur) cur.push({ x: p.x, y: p.y });
}

function sigUp() {
  SIG_MODAL.drawing = false;
}

// Trim the canvas to the tight bounding box of any drawn (non-transparent)
// pixel. Returns a data URL of the trimmed PNG, or null if nothing was
// drawn. Padding gives the strokes a small margin so they don't sit flush
// against the field boundary when stamped.
function trimCanvasToStrokes(srcCanvas, padding) {
  const w = srcCanvas.width, h = srcCanvas.height;
  if (w <= 0 || h <= 0) return null;
  const ctx = srcCanvas.getContext('2d');
  if (!ctx) return null;
  let data;
  try { data = ctx.getImageData(0, 0, w, h).data; }
  catch (_e) { return srcCanvas.toDataURL('image/png'); }
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = data[(y * w + x) * 4 + 3];
      if (a === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0 || maxY < 0) return null; // empty
  const pad = Math.max(0, padding | 0);
  const x0 = Math.max(0, minX - pad);
  const y0 = Math.max(0, minY - pad);
  const x1 = Math.min(w - 1, maxX + pad);
  const y1 = Math.min(h - 1, maxY + pad);
  const tw = x1 - x0 + 1;
  const th = y1 - y0 + 1;
  // Floor against degenerate output (a single pixel exports unusable PNGs).
  if (tw < 8 || th < 8) return null;
  const out = document.createElement('canvas');
  out.width = tw;
  out.height = th;
  const octx = out.getContext('2d');
  if (!octx) return null;
  octx.drawImage(srcCanvas, x0, y0, tw, th, 0, 0, tw, th);
  return out.toDataURL('image/png');
}

// Re-render the tracked stroke paths onto a fresh canvas with a stroke width
// that's proportional to the bounding box of all drawn points. The output
// has consistent relative stroke thickness across signers — regardless of
// whether they drew small or large in the modal — so pdf-lib's scaleToFit
// produces visually consistent strokes on the final PDF.
function renderProportionalSignature(strokes) {
  if (!strokes || strokes.length === 0) return null;
  // Compute the bounding box across every stroke.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let pointCount = 0;
  for (const stroke of strokes) {
    for (const p of stroke) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      pointCount++;
    }
  }
  if (pointCount < 2 || !isFinite(minX)) return null;
  const bboxW = maxX - minX;
  const bboxH = maxY - minY;
  // Floor against degenerate input — single tap, etc.
  if (bboxW < 4 || bboxH < 4) return null;

  // Render onto a normalized 600px-wide canvas (height proportional). This
  // gives every saved signature a consistent base resolution before pdf-lib
  // scales it into the field box.
  const TARGET_W = 600;
  const scale = TARGET_W / bboxW;
  const targetH = Math.round(bboxH * scale);
  const PAD = 18; // px in the target canvas
  const out = document.createElement('canvas');
  out.width = TARGET_W + PAD * 2;
  out.height = targetH + PAD * 2;
  const ctx = out.getContext('2d');
  if (!ctx) return null;

  // Stroke width = ~1.6% of bbox width — gives a confident pen feel that
  // reads well after pdf-lib scales it down to the field box.
  const lineWidth = Math.max(3, Math.round(TARGET_W * 0.016));
  ctx.strokeStyle = '#1a1816';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = lineWidth;

  for (const stroke of strokes) {
    if (!stroke || stroke.length === 0) continue;
    ctx.beginPath();
    const first = stroke[0];
    ctx.moveTo((first.x - minX) * scale + PAD, (first.y - minY) * scale + PAD);
    if (stroke.length === 1) {
      // Single point — render as a dot of stroke-width size.
      ctx.lineTo((first.x - minX) * scale + PAD + 0.01, (first.y - minY) * scale + PAD + 0.01);
    } else {
      for (let i = 1; i < stroke.length; i++) {
        const p = stroke[i];
        ctx.lineTo((p.x - minX) * scale + PAD, (p.y - minY) * scale + PAD);
      }
    }
    ctx.stroke();
  }

  return out.toDataURL('image/png');
}

function openSignatureModal(opts) {
  SIG_MODAL.callbacks = opts;
  SIG_MODAL.strokes = [];
  SIG_MODAL.root.classList.add('open');
  SIG_MODAL.root.setAttribute('aria-hidden', 'false');
  // Lock background scroll while the modal is open.
  document.body.style.overflow = 'hidden';
  // Reset state.
  sigSetHasDrawn(false);
  // Resync after the modal has actually laid out.
  requestAnimationFrame(() => {
    sigResyncSize();
    if (!SIG_MODAL.ctx) return;
    SIG_MODAL.ctx.clearRect(0, 0, SIG_MODAL.pad.width, SIG_MODAL.pad.height);
    sigApplyStrokeStyle();
  });
}

function closeSignatureModal() {
  SIG_MODAL.root.classList.remove('open');
  SIG_MODAL.root.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
  SIG_MODAL.callbacks = null;
  SIG_MODAL.drawing = false;
}

// One-time wiring of modal listeners (idempotent — module top-level scope).
(function wireSignatureModal() {
  const pad = SIG_MODAL.pad;
  if (!pad) return;
  // Pointer/touch handlers on the canvas.
  pad.addEventListener('mousedown', sigDown);
  window.addEventListener('mousemove', sigMove);
  window.addEventListener('mouseup', sigUp);
  pad.addEventListener('touchstart', sigDown, { passive: false });
  pad.addEventListener('touchmove', sigMove, { passive: false });
  pad.addEventListener('touchend', sigUp);
  // Resize observer keeps the canvas backing store synced if the viewport
  // shifts while the modal is open.
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (!SIG_MODAL.root.classList.contains('open')) return;
      // Resyncing blanks the canvas; if the user has drawn we keep their
      // strokes by trimming-and-restoring would distort proportions, so
      // just leave dimensions alone after the first paint to avoid wiping
      // their work mid-sign. The first sigResyncSize at open-time is
      // enough since the modal layout doesn't change once visible.
      if (SIG_MODAL.hasDrawn) return;
      sigResyncSize();
    });
    ro.observe(SIG_MODAL.padWrap);
  }
  window.addEventListener('resize', () => {
    if (!SIG_MODAL.root.classList.contains('open')) return;
    if (SIG_MODAL.hasDrawn) return;
    sigResyncSize();
  });

  // Buttons.
  SIG_MODAL.btnClear.addEventListener('click', () => {
    if (!SIG_MODAL.ctx) return;
    SIG_MODAL.ctx.clearRect(0, 0, SIG_MODAL.pad.width, SIG_MODAL.pad.height);
    sigApplyStrokeStyle();
    sigSetHasDrawn(false);
    SIG_MODAL.strokes = [];
    if (SIG_MODAL.callbacks?.onClear) SIG_MODAL.callbacks.onClear();
  });
  SIG_MODAL.btnCancel.addEventListener('click', () => {
    closeSignatureModal();
  });
  SIG_MODAL.btnSave.addEventListener('click', () => {
    if (!SIG_MODAL.hasDrawn) return;
    // Re-render the tracked stroke paths onto a fresh canvas with stroke
    // width proportional to the bounding box. This ensures every saved
    // signature ends up with the same relative stroke thickness, regardless
    // of how big or small the user drew. Falls back to the legacy bitmap
    // trim if path tracking is empty (e.g. extension-injected events).
    const dataUrl = renderProportionalSignature(SIG_MODAL.strokes)
      || trimCanvasToStrokes(SIG_MODAL.pad, 6 * Math.max(1, Math.min(window.devicePixelRatio || 1, 3)));
    if (!dataUrl) {
      // Effectively-empty signature — treat as a no-op rather than saving
      // a degenerate PNG that pdf-lib can't render usefully.
      closeSignatureModal();
      return;
    }
    const cb = SIG_MODAL.callbacks;
    closeSignatureModal();
    if (cb?.onSave) cb.onSave(dataUrl);
  });
  // Backdrop click (outside the card) closes without saving.
  SIG_MODAL.root.addEventListener('click', (e) => {
    if (e.target === SIG_MODAL.root) closeSignatureModal();
  });
  // Escape key closes without saving.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && SIG_MODAL.root.classList.contains('open')) closeSignatureModal();
  });
})();

// ── Recipient places a new field ───────────────────────────────────────────
function addRecipientField(pageNumber, xPct, yPct) {
  const def = FIELD_TYPES[selectedType];
  if (!def) return;
  // Clamp so it stays within the page.
  const x = Math.max(0, Math.min(xPct, 100 - def.defaultW));
  const y = Math.max(0, Math.min(yPct, 100 - def.defaultH));
  const id = 'new_' + (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
  const field = {
    id,
    field_type: selectedType,
    page: pageNumber,
    x, y,
    width: def.defaultW,
    height: def.defaultH,
    value: null,
  };
  recipientPlaced.push(field);
  renderFieldOverlay(field, true);
  updateSummary();
  checkReady();
}

function deleteRecipientField(id) {
  const idx = recipientPlaced.findIndex(f => f.id === id);
  if (idx === -1) return;
  recipientPlaced.splice(idx, 1);
  delete fieldValues[id];
  if (fieldEls[id]) {
    fieldEls[id].remove();
    delete fieldEls[id];
  }
  updateSummary();
  checkReady();
}

// ── Drag (recipient-placed only) ───────────────────────────────────────────
let dragState = null;
function startDrag(e, fieldId) {
  e.preventDefault();
  e.stopPropagation();
  const field = recipientPlaced.find(f => f.id === fieldId);
  if (!field) return;
  const overlay = fieldEls[fieldId];
  const pageDiv = pageEls[field.page - 1];
  if (!pageDiv || !overlay) return;
  const pageRect = pageDiv.getBoundingClientRect();
  const cx = e.touches ? e.touches[0].clientX : e.clientX;
  const cy = e.touches ? e.touches[0].clientY : e.clientY;
  const fxPx = (field.x / 100) * pageRect.width;
  const fyPx = (field.y / 100) * pageRect.height;
  dragState = {
    fieldId,
    pageDiv,
    offsetX: cx - pageRect.left - fxPx,
    offsetY: cy - pageRect.top - fyPx,
  };
  overlay.classList.add('dragging');
}

function moveDrag(e) {
  if (!dragState) return;
  e.preventDefault();
  const field = recipientPlaced.find(f => f.id === dragState.fieldId);
  if (!field) return;
  const pageRect = dragState.pageDiv.getBoundingClientRect();
  const cx = e.touches ? e.touches[0].clientX : e.clientX;
  const cy = e.touches ? e.touches[0].clientY : e.clientY;
  let nx = ((cx - pageRect.left - dragState.offsetX) / pageRect.width) * 100;
  let ny = ((cy - pageRect.top - dragState.offsetY) / pageRect.height) * 100;
  nx = Math.max(0, Math.min(nx, 100 - field.width));
  ny = Math.max(0, Math.min(ny, 100 - field.height));
  field.x = nx; field.y = ny;
  const overlay = fieldEls[field.id];
  if (overlay) {
    overlay.style.left = nx + '%';
    overlay.style.top = ny + '%';
  }
}

function endDrag() {
  if (!dragState) return;
  const overlay = fieldEls[dragState.fieldId];
  if (overlay) overlay.classList.remove('dragging');
  dragState = null;
  suppressClickUntil = Date.now() + 200;
}

// ── Resize (recipient-placed only) ─────────────────────────────────────────
let resizeState = null;
function startResize(e, fieldId) {
  e.preventDefault();
  e.stopPropagation();
  const field = recipientPlaced.find(f => f.id === fieldId);
  if (!field) return;
  const overlay = fieldEls[fieldId];
  const pageDiv = pageEls[field.page - 1];
  if (!pageDiv || !overlay) return;
  const cx = e.touches ? e.touches[0].clientX : e.clientX;
  const cy = e.touches ? e.touches[0].clientY : e.clientY;
  resizeState = { fieldId, pageDiv, lastX: cx, lastY: cy };
  overlay.classList.add('resizing');
}

function moveResize(e) {
  if (!resizeState) return;
  e.preventDefault();
  const field = recipientPlaced.find(f => f.id === resizeState.fieldId);
  if (!field) return;
  const pageRect = resizeState.pageDiv.getBoundingClientRect();
  const cx = e.touches ? e.touches[0].clientX : e.clientX;
  const cy = e.touches ? e.touches[0].clientY : e.clientY;
  const dxPct = ((cx - resizeState.lastX) / pageRect.width) * 100;
  const dyPct = ((cy - resizeState.lastY) / pageRect.height) * 100;
  resizeState.lastX = cx;
  resizeState.lastY = cy;
  let nw = Math.max(2, Math.min(field.width + dxPct, 100 - field.x));
  let nh = Math.max(1, Math.min(field.height + dyPct, 100 - field.y));
  field.width = nw; field.height = nh;
  const overlay = fieldEls[field.id];
  if (overlay) {
    overlay.style.width = nw + '%';
    overlay.style.height = nh + '%';
  }
}

function endResize() {
  if (!resizeState) return;
  const overlay = fieldEls[resizeState.fieldId];
  if (overlay) overlay.classList.remove('resizing');
  resizeState = null;
  suppressClickUntil = Date.now() + 200;
}

// Attach window-level listeners once.
window.addEventListener('mousemove', (e) => { moveDrag(e); moveResize(e); });
window.addEventListener('mouseup', () => { endDrag(); endResize(); });
window.addEventListener('touchmove', (e) => { moveDrag(e); moveResize(e); }, { passive: false });
window.addEventListener('touchend', () => { endDrag(); endResize(); });

// ── Sidebar summary + Finish gate ──────────────────────────────────────────
function updateSummary() {
  document.getElementById('count-sender').textContent = String(SENDER_FIELDS.length);
  document.getElementById('count-you').textContent = String(recipientPlaced.length);
  if (GHOST_FIELDS.length > 0) {
    document.getElementById('count-ghost').textContent = String(GHOST_FIELDS.length);
    document.getElementById('ghost-row').style.display = '';
  }
}

function checkReady() {
  const anyFilled = Object.values(fieldValues).some(v => typeof v === 'string' && v.trim().length > 0);
  const anyPlaced = recipientPlaced.length > 0;
  document.getElementById('btn-finish').disabled = !(anyFilled || anyPlaced);
}

// ── Submit ─────────────────────────────────────────────────────────────────
document.getElementById('btn-finish').addEventListener('click', async () => {
  const btn = document.getElementById('btn-finish');
  const status = document.getElementById('submit-status');
  btn.disabled = true;
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="animation:spin 1s linear infinite"><circle cx="12" cy="12" r="9" stroke-dasharray="40 60"/></svg>Submitting…';
  status.style.display = 'none';

  // Filter values down to the fields that still exist (in case the recipient
  // typed into a sender-placed field, then placed and deleted some of their own).
  const cleanValues = {};
  for (const [k, v] of Object.entries(fieldValues)) {
    if (typeof v !== 'string' || v.length === 0) continue;
    if (k.startsWith('new_')) continue; // recipient-placed values go in newFields[]
    cleanValues[k] = v;
  }

  // Build newFields payload — only fields placed fresh in THIS session (id starts
  // with 'new_'). Drop the temp client id; server assigns its own UUID on insert.
  const newFields = recipientPlaced
    .filter(f => typeof f.id === 'string' && f.id.startsWith('new_'))
    .map(f => ({
      field_type: f.field_type,
      page: f.page,
      x: f.x,
      y: f.y,
      width: f.width,
      height: f.height,
      value: f.value || fieldValues[f.id] || null,
    }));

  try {
    // POST goes directly to the Edge Function (the current page may be the
    // bootstrapper on a different domain).
    const edgeFnUrl = ${JSON.stringify(toPublicUrl(SUPABASE_URL))} + '/functions/v1/sign?token=' + encodeURIComponent(TOKEN);
    const res = await fetch(edgeFnUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: cleanValues, newFields, _token: TOKEN }),
    });
    if (res.ok) {
      const data = await res.json();
      document.open(); document.write(data.html); document.close();
    } else {
      const err = await res.json().catch(() => ({ error: 'Unknown error' }));
      status.textContent = err.error || 'Failed to submit. Please try again.';
      status.classList.add('error');
      status.style.display = 'inline-block';
      btn.disabled = false;
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>Finish Signing';
    }
  } catch (e) {
    status.textContent = 'Network error. Please check your connection and try again.';
    status.classList.add('error');
    status.style.display = 'inline-block';
    btn.disabled = false;
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>Finish Signing';
  }
});

// Spin keyframes for the submitting state.
const styleEl = document.createElement('style');
styleEl.textContent = '@keyframes spin{to{transform:rotate(360deg)}}';
document.head.appendChild(styleEl);

init().catch(err => {
  console.error('Sign page init failed:', err);
  const c = document.getElementById('pdf-container');
  if (c) c.innerHTML = '<div class="pdf-loading" style="color:#e9c0c0">Failed to initialize the signing page. Please refresh.</div>';
});
</script>
${SHELL_END}`
}

// ── Main Router ──────────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS })

  const url = new URL(req.url)
  const token = url.searchParams.get('token')
  if (!token) return htmlJson(errorPage('Missing signing token.'), 400)

  if (req.method === 'GET') {
    // A browser navigating directly here (no X-Bootstrapper header) needs an
    // HTML shell, not the JSON envelope. If an external bootstrapper is
    // configured (hosted deploys), redirect to it; otherwise serve the inline
    // bootstrapper so the standalone app has no external dependency.
    if (!req.headers.get('x-bootstrapper')) {
      if (SIGN_BOOTSTRAPPER_URL) {
        const dest = `${SIGN_BOOTSTRAPPER_URL}?token=${encodeURIComponent(token)}`
        return new Response(null, { status: 302, headers: { Location: dest, ...CORS } })
      }
      return serveInlineBootstrapper()
    }
    try { return await handleGet(token, req) }
    catch (e) { console.error('GET error:', e); return htmlJson(errorPage('Something went wrong loading the document. Please try again.'), 500) }
  }
  if (req.method === 'POST') {
    try { return await handlePost(token, req) }
    catch (e) { console.error('POST error:', e); return jsonRes({ error: 'Internal server error' }, 500) }
  }
  return htmlJson(errorPage('Method not allowed.'), 405)
})

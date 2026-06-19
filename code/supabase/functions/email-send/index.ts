// Supabase Edge Function: email-send
// Sends emails via Gmail API using stored OAuth tokens.
// Supports single sends and campaign batch sends.
// Handles token refresh automatically when expired.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { ensureCronVaultSecrets } from '../_shared/ensureCronVault.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
/** Required on many deployments for anonymous GETs (pixels, link clicks) — img tags cannot send headers. */
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? ''
const GOOGLE_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') ?? ''
const GOOGLE_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') ?? ''
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') ?? ''
const RESEND_FROM_EMAIL = Deno.env.get('RESEND_FROM_EMAIL') ?? 'onboarding@resend.dev'

function getSupabase() {
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
}

async function verifyOrgMembership(
  userId: string,
  orgId: string
): Promise<{ role: string } | null> {
  const supabase = getSupabase()
  const { data } = await supabase
    .from('kit_organization_members')
    .select('role')
    .eq('org_id', orgId)
    .eq('user_id', userId)
    .maybeSingle()
  return data
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-user-jwt'
}

function jsonOk(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  })
}

function jsonError(msg: string, status = 400, code?: string): Response {
  return new Response(JSON.stringify({ error: msg, ...(code ? { code } : {}) }), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  })
}

// Older kit_campaigns rows / PostgREST caches may lack body_schema columns or dnd editor_type.
function isMissingBodySchemaColumns(message: string): boolean {
  const m = message.toLowerCase()
  return (
    (m.includes('body_schema') && (m.includes('schema cache') || m.includes('does not exist'))) ||
    (m.includes('body_schema_b') && (m.includes('schema cache') || m.includes('does not exist')))
  )
}

function isKitCampaignsEditorTypeConstraint(message: string): boolean {
  const m = message.toLowerCase()
  return m.includes('kit_campaigns_editor_type_check') || m.includes('editor_type_check')
}

function stripCampaignSchemaFields(row: Record<string, unknown>): Record<string, unknown> {
  const next = { ...row }
  delete next.body_schema
  delete next.body_schema_b
  return next
}

function downgradeDndEditorType(row: Record<string, unknown>): Record<string, unknown> {
  const next = { ...row }
  if (next.editor_type === 'dnd') next.editor_type = 'rich'
  return next
}

type SupabaseClient = ReturnType<typeof getSupabase>

/** Insert into kit_campaigns with retries for DBs that lag migrations (mirrors renderer createCampaign). */
async function insertKitCampaignCompatible(
  supabase: SupabaseClient,
  insertRow: Record<string, unknown>,
): Promise<{ data: Record<string, unknown> | null; error: { message: string } | null }> {
  let res = await supabase.from('kit_campaigns').insert(insertRow).select('*').single()
  if (!res.error) return { data: res.data as Record<string, unknown>, error: null }

  if (isMissingBodySchemaColumns(res.error.message)) {
    const stripped = stripCampaignSchemaFields(insertRow)
    res = await supabase.from('kit_campaigns').insert(stripped).select('*').single()
    if (!res.error) return { data: res.data as Record<string, unknown>, error: null }
  }

  if (res.error && isKitCampaignsEditorTypeConstraint(res.error.message)) {
    const fallback = downgradeDndEditorType(stripCampaignSchemaFields(insertRow))
    res = await supabase.from('kit_campaigns').insert(fallback).select('*').single()
  }

  return {
    data: res.data as Record<string, unknown> | null,
    error: res.error ? { message: res.error.message } : null,
  }
}

// ---------------------------------------------------------------------------
// Token refresh
// ---------------------------------------------------------------------------

async function ensureFreshToken(connectionId: string): Promise<string | null> {
  const supabase = getSupabase()
  const { data: conn } = await supabase
    .from('kit_email_connections')
    .select('access_token, refresh_token, token_expires_at')
    .eq('id', connectionId)
    .single()

  if (!conn) return null

  // If token hasn't expired yet (with 5min buffer), use it
  if (conn.token_expires_at) {
    const expiresAt = new Date(conn.token_expires_at).getTime()
    if (Date.now() < expiresAt - 5 * 60 * 1000) {
      return conn.access_token
    }
  }

  // Refresh the token
  if (!conn.refresh_token) return null

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: conn.refresh_token,
      grant_type: 'refresh_token'
    })
  })

  const tokens = (await tokenRes.json()) as {
    access_token?: string
    expires_in?: number
  }

  if (!tokenRes.ok || !tokens.access_token) return null

  await supabase
    .from('kit_email_connections')
    .update({
      access_token: tokens.access_token,
      token_expires_at: tokens.expires_in
        ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
        : null
    })
    .eq('id', connectionId)

  return tokens.access_token
}

// ---------------------------------------------------------------------------
// Build RFC 2822 HTML message with unsubscribe footer + base64url encode
// ---------------------------------------------------------------------------

/** Query strings contain `&`; inside quoted HTML attributes that must be `&amp;` or clients truncate URLs (breaking pixels / links). */
function escapeHtmlAttrUrl(url: string): string {
  return url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function buildUnsubscribeUrl(userId: string, recipientEmail: string): string {
  const base = Deno.env.get('SUPABASE_URL') ?? ''
  const u = new URL(`${base}/functions/v1/email-unsubscribe`)
  u.searchParams.set('uid', userId)
  u.searchParams.set('email', recipientEmail)
  if (SUPABASE_ANON_KEY) u.searchParams.set('apikey', SUPABASE_ANON_KEY)
  return u.toString()
}

/** Escape text node content for safe inclusion in the footer HTML. */
function escapeHtmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Shown when a marketing send is attempted with the footer enabled but no
// configured address. The client matches on `code` (not the prose) to open the
// inline "add your address" prompt. Keep message in sync with
// src/renderer/tools/email/lib/marketing-footer-copy.ts → MARKETING_FOOTER_SEND_BLOCKED.
const SENDER_ADDRESS_MISSING_ERROR =
  'Add your business address before sending, or turn off the address footer in Settings.'
const SENDER_ADDRESS_REQUIRED_CODE = 'SENDER_ADDRESS_REQUIRED'

function senderAddressError(): Response {
  return jsonError(SENDER_ADDRESS_MISSING_ERROR, 400, SENDER_ADDRESS_REQUIRED_CODE)
}

interface SenderFooter {
  /** Whether the user wants an address footer attached at all. */
  enabled: boolean
  /** HTML-formatted address block, or null when enabled but unconfigured. */
  html: string | null
}

/**
 * Load the sender's marketing-footer state. When `include_in_footer` is false
 * the user has opted out — no footer AND no hard block. When enabled (or no row
 * exists, which defaults to enabled) the address is required: callers MUST
 * hard-block the marketing send when `enabled && !html`, except test sends to
 * the sender's own inbox.
 */
async function loadSenderFooter(userId: string): Promise<SenderFooter> {
  const supabase = getSupabase()
  const { data } = await supabase
    .from('kit_email_sender_profiles')
    .select('business_name, physical_address, include_in_footer')
    .eq('user_id', userId)
    .maybeSingle()
  // No row → default to enabled (compliant default) so the user is prompted.
  if (data && data.include_in_footer === false) return { enabled: false, html: null }
  const addr = (data?.physical_address ?? '').trim()
  if (!addr) return { enabled: true, html: null }
  const lines: string[] = []
  const biz = (data?.business_name ?? '').trim()
  if (biz) lines.push(escapeHtmlText(biz))
  for (const raw of addr.split(/\r?\n/)) {
    const t = raw.trim()
    if (t) lines.push(escapeHtmlText(t))
  }
  return { enabled: true, html: lines.join('<br>') }
}

// Rewrite every <a href> to route through the email-click tracker so we can
// record click events. Skips:
//   * mailto:/tel:/# anchors
//   * the unsubscribe link itself (already special-purpose)
//   * already-tracked links (idempotent)
function rewriteLinksForClickTracking(html: string, emailId: string, unsubUrl: string): string {
  const trackerBase = `${SUPABASE_URL}/functions/v1/email-click`
  const encoder = (raw: string) => {
    // base64url encode the destination URL.
    const utf8 = unescape(encodeURIComponent(raw))
    const base = btoa(utf8)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    const u = new URL(`${SUPABASE_URL}/functions/v1/email-click`)
    u.searchParams.set('eid', emailId)
    u.searchParams.set('u', base)
    if (SUPABASE_ANON_KEY) u.searchParams.set('apikey', SUPABASE_ANON_KEY)
    return u.toString()
  }

  return html.replace(/<a\s+([^>]*?)href=(["'])([^"']+)\2([^>]*)>/gi, (match, before, q, href, after) => {
    const trimmed = href.trim()
    if (
      !trimmed ||
      trimmed.startsWith('#') ||
      trimmed.startsWith('mailto:') ||
      trimmed.startsWith('tel:') ||
      trimmed.startsWith(trackerBase) ||
      trimmed === unsubUrl
    ) {
      return match
    }
    return `<a ${before}href=${q}${escapeHtmlAttrUrl(encoder(trimmed))}${q}${after}>`
  })
}

function wrapHtmlBody(
  htmlBody: string,
  userId: string,
  recipientEmail: string,
  trackingEmailId?: string,
  trackingEnabled = true,
  senderAddressHtml?: string | null,
  includeMarketingFooter = true,
): string {
  const unsubUrl = includeMarketingFooter ? buildUnsubscribeUrl(userId, recipientEmail) : ''
  const pixelSrc = (() => {
    if (!trackingEmailId || !trackingEnabled) return ''
    const u = new URL(`${SUPABASE_URL}/functions/v1/email-track`)
    u.searchParams.set('id', trackingEmailId)
    if (SUPABASE_ANON_KEY) u.searchParams.set('apikey', SUPABASE_ANON_KEY)
    return u.toString()
  })()
  const trackingPixel = pixelSrc
    ? `<img src="${escapeHtmlAttrUrl(pixelSrc)}" width="1" height="1" alt="" style="width:1px;height:1px;border:0;outline:none;text-decoration:none;display:block;max-width:1px;max-height:1px;opacity:0;overflow:hidden" />`
    : ''

  let body = htmlBody
  // Click tracking wraps links only when both an email id is known and the
  // user opted in to tracking for this send. We do this before injecting the
  // footer so the unsubscribe link itself is never rewritten.
  if (trackingEmailId && trackingEnabled) {
    body = rewriteLinksForClickTracking(body, trackingEmailId, unsubUrl)
  }

  if (!includeMarketingFooter) {
    if (!trackingPixel) return body
    if (/<\/body>/i.test(body)) {
      return body.replace(/<\/body>/i, `${trackingPixel}</body>`)
    }
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="font-family:system-ui,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1a1816;line-height:1.6">${body}${trackingPixel}</body></html>`
  }

  const addressBlock = senderAddressHtml
    ? `<div style="margin-top:8px;">${senderAddressHtml}</div>`
    : ''

  const footer = `
<div style="margin-top:32px;padding-top:16px;border-top:1px solid #e8e3db;font-size:11px;color:#b0aa9f;line-height:1.5;">
  You received this email because you're on this sender's mailing list.<br>
  <a href="${escapeHtmlAttrUrl(unsubUrl)}" style="color:#b0aa9f;text-decoration:underline;">Unsubscribe</a> to stop receiving emails like this.${addressBlock}
</div>${trackingPixel}`

  if (/<\/body>/i.test(body)) {
    return body.replace(/<\/body>/i, `${footer}</body>`)
  }
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="font-family:system-ui,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1a1816;line-height:1.6">${body}${footer}</body></html>`
}

function buildRawMessage(opts: {
  from: string
  to: string
  toName?: string
  subject: string
  htmlBody: string
  userId: string
  trackingEmailId?: string
  trackingEnabled?: boolean
  senderAddressHtml?: string | null
  includeMarketingFooter?: boolean
}): string {
  const toHeader = opts.toName ? `"${opts.toName}" <${opts.to}>` : opts.to
  const wrappedHtml = wrapHtmlBody(
    opts.htmlBody,
    opts.userId,
    opts.to,
    opts.trackingEmailId,
    opts.trackingEnabled !== false,
    opts.senderAddressHtml,
    opts.includeMarketingFooter !== false,
  )

  // Also produce a plain-text fallback by stripping HTML tags
  const plainText = wrappedHtml
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()

  const boundary = `----=_Part_${Date.now()}`

  const lines = [
    `From: ${opts.from}`,
    `To: ${toHeader}`,
    `Subject: =?UTF-8?B?${btoa(unescape(encodeURIComponent(opts.subject)))}?=`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    plainText,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    btoa(unescape(encodeURIComponent(wrappedHtml))),
    '',
    `--${boundary}--`
  ]

  const raw = lines.join('\r\n')
  return btoa(unescape(encodeURIComponent(raw)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

// ---------------------------------------------------------------------------
// Send a single email via Gmail API
// ---------------------------------------------------------------------------

async function sendViaGmail(
  accessToken: string,
  fromEmail: string,
  to: string,
  toName: string | undefined,
  subject: string,
  htmlBody: string,
  userId: string,
  trackingEmailId?: string,
  trackingEnabled = true,
  senderAddressHtml?: string | null,
  includeMarketingFooter = true,
): Promise<{ messageId: string | null; error: string | null }> {
  const raw = buildRawMessage({
    from: fromEmail,
    to,
    toName,
    subject,
    htmlBody,
    userId,
    trackingEmailId,
    trackingEnabled,
    senderAddressHtml,
    includeMarketingFooter,
  })

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ raw })
  })

  if (!res.ok) {
    const errData = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
    return { messageId: null, error: errData.error?.message ?? `Gmail API error: ${res.status}` }
  }

  const data = (await res.json()) as { id?: string }
  return { messageId: data.id ?? null, error: null }
}

// ---------------------------------------------------------------------------
// Transactional send path (envelope invites, completion notices, etc.)
//
// Differs from the marketing/campaign send path in three ways:
//   1. No unsubscribe footer is appended (these are 1:1 transactional emails).
//   2. No tracking pixel or click-rewriting (recipient opens once, replies).
//   3. Provider is selected at send-time: Gmail when the sender has an active
//      OAuth connection, otherwise Resend as a fallback.
//
// Both Gmail and Resend transactional sends share the same MIME-free path:
// Gmail accepts a raw RFC822 message; Resend accepts JSON. Build per-provider.
// ---------------------------------------------------------------------------

function buildTransactionalRawMessage(opts: {
  from: string
  to: string
  toName?: string
  subject: string
  htmlBody: string
}): string {
  const toHeader = opts.toName ? `"${opts.toName}" <${opts.to}>` : opts.to
  const plainText = opts.htmlBody
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()

  const boundary = `----=_TxPart_${Date.now()}`
  const lines = [
    `From: ${opts.from}`,
    `To: ${toHeader}`,
    `Subject: =?UTF-8?B?${btoa(unescape(encodeURIComponent(opts.subject)))}?=`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    plainText,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    btoa(unescape(encodeURIComponent(opts.htmlBody))),
    '',
    `--${boundary}--`,
  ]
  return btoa(unescape(encodeURIComponent(lines.join('\r\n'))))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

async function sendTransactionalViaGmail(opts: {
  accessToken: string
  fromEmail: string
  to: string
  toName?: string
  subject: string
  htmlBody: string
}): Promise<{ messageId: string | null; error: string | null }> {
  const raw = buildTransactionalRawMessage({
    from: opts.fromEmail,
    to: opts.to,
    toName: opts.toName,
    subject: opts.subject,
    htmlBody: opts.htmlBody,
  })
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw }),
  })
  if (!res.ok) {
    const errData = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
    return { messageId: null, error: errData.error?.message ?? `Gmail API error: ${res.status}` }
  }
  const data = (await res.json()) as { id?: string }
  return { messageId: data.id ?? null, error: null }
}

async function sendViaResend(opts: {
  to: string
  subject: string
  htmlBody: string
  fromName?: string
}): Promise<{ messageId: string | null; error: string | null }> {
  if (!RESEND_API_KEY) {
    return { messageId: null, error: 'RESEND_API_KEY not configured' }
  }
  const fromHeader = opts.fromName
    ? `"${opts.fromName.replace(/"/g, '')}" <${RESEND_FROM_EMAIL}>`
    : RESEND_FROM_EMAIL
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromHeader,
      to: opts.to,
      subject: opts.subject,
      html: opts.htmlBody,
    }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    return { messageId: null, error: `Resend ${res.status}: ${text.slice(0, 200)}` }
  }
  const data = (await res.json().catch(() => ({}))) as { id?: string }
  return { messageId: data.id ?? null, error: null }
}

/**
 * Look up the most recent Gmail connection for (user_id, org_id). Falls back to
 * user_id only when the org-scoped lookup misses, which can happen for users
 * who connected Gmail in one org and are now sending from another.
 */
async function findActiveGmailConnection(
  userId: string,
  orgId: string,
): Promise<{ id: string; email_address: string } | null> {
  const supabase = getSupabase()
  const scoped = await supabase
    .from('kit_email_connections')
    .select('id, email_address')
    .eq('user_id', userId)
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (scoped.data) return scoped.data as { id: string; email_address: string }
  const userOnly = await supabase
    .from('kit_email_connections')
    .select('id, email_address')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return (userOnly.data as { id: string; email_address: string } | null) ?? null
}

type TransactionalSendBody = {
  user_id: string
  org_id: string
  from_user_id: string
  to_email: string
  to_name?: string
  subject: string
  html: string
  from_name?: string
  allow_fallback?: boolean
}

/**
 * Shared transactional send. Tries Gmail (using from_user_id's connection),
 * falls back to Resend if no connection or Gmail returns an error and
 * allow_fallback is true. Logs every attempt to kit_emails with
 * send_type='transactional'.
 */
async function performTransactionalSend(body: TransactionalSendBody): Promise<Response> {
  const supabase = getSupabase()

  if (!body.to_email || !body.subject || !body.html) {
    return jsonError('Missing required fields (to_email, subject, html)')
  }

  // Quota enforcement (against the from_user, not the requestor — same person
  // for renderer-initiated sends, sender for sign-completion sends).
  const usage = await getUsageCounts(body.from_user_id)
  if (usage.daily_sent >= DAILY_LIMIT) {
    return jsonError(`Daily limit reached (${usage.daily_sent}/${DAILY_LIMIT}).`, 429)
  }
  if (usage.monthly_sent >= MONTHLY_LIMIT) {
    return jsonError(`Monthly limit reached (${usage.monthly_sent}/${MONTHLY_LIMIT}).`, 429)
  }

  const now = new Date()
  const usageMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

  const insertRow: Record<string, unknown> = {
    user_id: body.from_user_id,
    org_id: body.org_id,
    to_email: body.to_email,
    to_name: body.to_name ?? null,
    subject: body.subject,
    body: body.html,
    status: 'queued',
    send_type: 'transactional',
    tracking_enabled: false,
    is_test: false,
    usage_month: usageMonth,
  }

  const { data: emailRecord, error: insertError } = await supabase
    .from('kit_emails')
    .insert(insertRow)
    .select('id')
    .single()

  if (insertError) {
    // The kit_emails CHECK constraint may not yet allow 'transactional' on
    // older databases. Retry without the send_type column so the send still
    // goes through; log a one-time warning in the response so we know to run
    // the migration.
    const fallbackRow = { ...insertRow }
    delete fallbackRow.send_type
    const retry = await supabase.from('kit_emails').insert(fallbackRow).select('id').single()
    if (retry.error) {
      return jsonError(`Failed to create email record: ${retry.error.message}`)
    }
    Object.assign(emailRecord ?? {}, retry.data ?? {})
  }

  const emailId = (emailRecord as { id: string } | null)?.id

  // 1) Try Gmail
  const conn = await findActiveGmailConnection(body.from_user_id, body.org_id)
  if (conn) {
    const accessToken = await ensureFreshToken(conn.id)
    if (accessToken) {
      const gmailResult = await sendTransactionalViaGmail({
        accessToken,
        fromEmail: conn.email_address,
        to: body.to_email,
        toName: body.to_name,
        subject: body.subject,
        htmlBody: body.html,
      })
      if (!gmailResult.error) {
        if (emailId) {
          await supabase
            .from('kit_emails')
            .update({
              status: 'sent',
              gmail_message_id: gmailResult.messageId,
              connection_id: conn.id,
              sent_at: new Date().toISOString(),
            })
            .eq('id', emailId)
        }
        return jsonOk({
          email_id: emailId,
          provider: 'gmail',
          message_id: gmailResult.messageId,
          status: 'sent',
        })
      }
      // Gmail send error — fall through to Resend if allowed.
      if (!body.allow_fallback) {
        if (emailId) {
          await supabase
            .from('kit_emails')
            .update({ status: 'failed', error_message: gmailResult.error })
            .eq('id', emailId)
        }
        return jsonError(gmailResult.error ?? 'Gmail send failed')
      }
    }
  }

  // 2) Fallback: Resend. If fallback is disabled OR Resend isn't configured
  // (no API key), surface need_gmail_connect so the UI prompts the user.
  if (!body.allow_fallback || !RESEND_API_KEY) {
    if (emailId) {
      await supabase
        .from('kit_emails')
        .update({ status: 'failed', error_message: 'no_send_path' })
        .eq('id', emailId)
    }
    return new Response(
      JSON.stringify({ error: 'no_send_path', need_gmail_connect: true }),
      { status: 400, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS } },
    )
  }

  const resendResult = await sendViaResend({
    to: body.to_email,
    subject: body.subject,
    htmlBody: body.html,
    fromName: body.from_name,
  })

  if (resendResult.error) {
    if (emailId) {
      await supabase
        .from('kit_emails')
        .update({ status: 'failed', error_message: resendResult.error })
        .eq('id', emailId)
    }
    return jsonError(resendResult.error)
  }

  if (emailId) {
    await supabase
      .from('kit_emails')
      .update({
        status: 'sent',
        gmail_message_id: resendResult.messageId, // reuse this column for any provider message id
        sent_at: new Date().toISOString(),
      })
      .eq('id', emailId)
  }
  return jsonOk({
    email_id: emailId,
    provider: 'resend',
    message_id: resendResult.messageId,
    status: 'sent',
  })
}

/** User-JWT path: caller is the from-user. */
async function handleSendTransactional(body: Record<string, unknown>): Promise<Response> {
  return performTransactionalSend({
    user_id: body.user_id as string,
    org_id: body.org_id as string,
    from_user_id: body.user_id as string,
    to_email: body.to_email as string,
    to_name: body.to_name as string | undefined,
    subject: body.subject as string,
    html: body.html as string,
    from_name: body.from_name as string | undefined,
    allow_fallback: body.allow_fallback !== false,
  })
}

/** Service-role path: caller (e.g. the `sign` edge function) names the from-user explicitly. */
async function handleSendTransactionalAdmin(body: Record<string, unknown>): Promise<Response> {
  const fromUserId = body.from_user_id as string | undefined
  const orgId = body.org_id as string | undefined
  if (!fromUserId || !orgId) return jsonError('Missing from_user_id or org_id')
  return performTransactionalSend({
    user_id: fromUserId,
    org_id: orgId,
    from_user_id: fromUserId,
    to_email: body.to_email as string,
    to_name: body.to_name as string | undefined,
    subject: body.subject as string,
    html: body.html as string,
    from_name: body.from_name as string | undefined,
    allow_fallback: body.allow_fallback !== false,
  })
}

// ---------------------------------------------------------------------------
// Replace merge fields in a template string
// ---------------------------------------------------------------------------

function replaceMergeFields(
  text: string,
  contact: { first_name?: string; last_name?: string; company?: string; email: string }
): string {
  return text
    .replace(/\[first_name\]/g, contact.first_name ?? '')
    .replace(/\[last_name\]/g, contact.last_name ?? '')
    .replace(/\[company\]/g, contact.company ?? '')
    .replace(/\[email\]/g, contact.email)
}

// ---------------------------------------------------------------------------
// Usage counting helper (shared by limit enforcement + usage endpoint)
// ---------------------------------------------------------------------------

const MONTHLY_LIMIT = 1000
const DAILY_LIMIT = 500

async function getUsageCounts(userId: string): Promise<{ monthly_sent: number; daily_sent: number }> {
  const supabase = getSupabase()
  const now = new Date()
  const usageMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const startOfDay = new Date()
  startOfDay.setHours(0, 0, 0, 0)

  const [{ count: monthly }, { count: daily }] = await Promise.all([
    supabase
      .from('kit_emails')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('usage_month', usageMonth)
      .eq('status', 'sent')
      .eq('is_test', false),
    supabase
      .from('kit_emails')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('status', 'sent')
      .eq('is_test', false)
      .gte('sent_at', startOfDay.toISOString())
  ])

  return { monthly_sent: monthly ?? 0, daily_sent: daily ?? 0 }
}

// ---------------------------------------------------------------------------
// SEND action: send a single email
// ---------------------------------------------------------------------------

type SendType = 'single' | 'bulk' | 'campaign' | 'automation'

type PerformSendBody = {
  user_id: string
  org_id: string
  connection_id: string
  to_email: string
  to_name?: string
  subject: string
  body: string
  contact_id?: string
  send_type?: SendType
  tracking_enabled?: boolean
  is_test?: boolean
  workflow_run_id?: string | null
  workflow_id?: string | null
  workflow_version_id?: string | null
  workflow_node_id?: string | null
  send_batch_id?: string | null
}

/** Shared Gmail send path (used by user JWT `send` and service-role automation sends). */
async function performSend(body: PerformSendBody): Promise<Response> {
  const supabase = getSupabase()
  const isTest = body.is_test === true

  // Test sends do not count toward quota and skip unsubscribe checks — they go
  // to the sender's own inbox, not the recipient list.
  if (!isTest) {
    const usage = await getUsageCounts(body.user_id)
    if (usage.daily_sent >= DAILY_LIMIT) {
      return jsonError(`Daily limit reached (${usage.daily_sent}/${DAILY_LIMIT}). Try again tomorrow.`, 429)
    }
    if (usage.monthly_sent >= MONTHLY_LIMIT) {
      return jsonError(`Monthly limit reached (${usage.monthly_sent}/${MONTHLY_LIMIT}).`, 429)
    }

    const { data: unsub } = await supabase
      .from('kit_email_unsubscribes')
      .select('id')
      .eq('user_id', body.user_id)
      .eq('email', body.to_email.toLowerCase())
      .maybeSingle()

    if (unsub) return jsonError(`${body.to_email} has unsubscribed from your emails`)

    const { data: suppressed } = await supabase
      .from('kit_email_suppressions')
      .select('id, reason')
      .eq('user_id', body.user_id)
      .eq('email', body.to_email.toLowerCase())
      .maybeSingle()

    if (suppressed) {
      return jsonError(
        `${body.to_email} is on your suppression list${suppressed.reason ? ` (${suppressed.reason})` : ''}`,
      )
    }
  }

  const accessToken = await ensureFreshToken(body.connection_id)
  if (!accessToken) return jsonError('Could not get valid access token. Reconnect Gmail.')

  // Get sender email + org_id (fallback for callers that don't supply org_id).
  const { data: conn } = await supabase
    .from('kit_email_connections')
    .select('email_address, org_id')
    .eq('id', body.connection_id)
    .single()

  if (!conn) return jsonError('Connection not found')

  // org_id is NOT NULL on kit_emails. Resolve it explicitly so a missing field
  // surfaces as a clean 400 instead of a Postgres null-constraint violation.
  const orgId = body.org_id ?? (conn as { org_id?: string }).org_id ?? null
  if (!orgId) return jsonError('Could not resolve org for send')

  const sendType: SendType = body.send_type ?? 'single'
  // 1:1 Compose singles are personal outreach — no mailing-list footer or address block.
  const includeMarketingFooter = sendType !== 'single'

  // Marketing footer address (CAN-SPAM). Hard-block real sends with no address
  // when the footer is enabled; test sends go to the sender's own inbox and are
  // exempt. When the user has turned the footer off, no block and no footer.
  const senderFooter = await loadSenderFooter(body.user_id)
  if (!isTest && includeMarketingFooter && senderFooter.enabled && !senderFooter.html) {
    return senderAddressError()
  }
  const senderAddressHtml = includeMarketingFooter ? senderFooter.html : null

  const now = new Date()
  const usageMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

  const insertRow: Record<string, unknown> = {
    user_id: body.user_id,
    org_id: orgId,
    connection_id: body.connection_id,
    contact_id: body.contact_id ?? null,
    to_email: body.to_email,
    to_name: body.to_name ?? null,
    subject: body.subject,
    body: body.body,
    status: 'queued',
    send_type: sendType,
    tracking_enabled: body.tracking_enabled !== false,
    is_test: isTest,
    usage_month: usageMonth,
    send_batch_id: body.send_batch_id ?? crypto.randomUUID(),
  }
  if (body.workflow_run_id) {
    insertRow.workflow_run_id = body.workflow_run_id
  }
  if (body.workflow_id) {
    insertRow.workflow_id = body.workflow_id
  }
  if (body.workflow_version_id) {
    insertRow.workflow_version_id = body.workflow_version_id
  }
  if (body.workflow_node_id) {
    insertRow.workflow_node_id = body.workflow_node_id
  }

  // Create email record
  const { data: emailRecord, error: insertError } = await supabase
    .from('kit_emails')
    .insert(insertRow)
    .select('id')
    .single()

  if (insertError) return jsonError(`Failed to create email record: ${insertError.message}`)

  // Send via Gmail
  const result = await sendViaGmail(
    accessToken,
    conn.email_address,
    body.to_email,
    body.to_name,
    body.subject,
    body.body,
    body.user_id,
    body.tracking_enabled !== false ? emailRecord.id : undefined,
    body.tracking_enabled !== false,
    senderAddressHtml,
    includeMarketingFooter,
  )

  // Update record with result
  await supabase
    .from('kit_emails')
    .update({
      status: result.error ? 'failed' : 'sent',
      gmail_message_id: result.messageId,
      error_message: result.error,
      sent_at: result.error ? null : new Date().toISOString()
    })
    .eq('id', emailRecord.id)

  if (result.error) return jsonError(result.error)

  return jsonOk({
    email_id: emailRecord.id,
    gmail_message_id: result.messageId,
    status: 'sent'
  })
}

async function handleSend(body: {
  user_id: string
  org_id: string
  connection_id: string
  to_email: string
  to_name?: string
  subject: string
  body: string
  contact_id?: string
  send_type?: SendType
  tracking_enabled?: boolean
  is_test?: boolean
  workflow_run_id?: string | null
}): Promise<Response> {
  return performSend({
    ...body,
    send_type: body.send_type ?? 'single',
    workflow_run_id: body.workflow_run_id ?? null,
  })
}

/** Service-role only: automation runner sends on behalf of workflow.sender_user_id. */
async function handleSendAutomationAdmin(body: Record<string, unknown>): Promise<Response> {
  const supabase = getSupabase()
  const userId = body.user_id as string
  const orgId = body.org_id as string
  const connectionId = body.connection_id as string
  const contactId = body.contact_id as string
  const workflowRunId = body.workflow_run_id as string
  const subject = body.subject as string
  const htmlBody = body.body as string
  const trackingEnabled = body.tracking_enabled !== false
  const isTest = body.is_test === true

  if (!userId || !orgId || !connectionId || !contactId || !workflowRunId || !subject || !htmlBody) {
    return jsonError('Missing required fields for automation send')
  }

  const { data: run } = await supabase
    .from('kit_workflow_runs')
    .select('id, workflow_id, workflow_version_id, org_id, contact_id, status, is_test')
    .eq('id', workflowRunId)
    .maybeSingle()

  if (!run) return jsonError('Workflow run not found')
  if (run.org_id !== orgId) return jsonError('org_id mismatch')
  if (run.contact_id !== contactId) return jsonError('contact_id mismatch')
  if (!['waiting', 'running'].includes(run.status as string)) {
    return jsonError('Run is not active')
  }
  if (Boolean(run.is_test) !== isTest) return jsonError('is_test mismatch for run')

  const { data: contact } = await supabase
    .from('kit_contacts')
    .select('email, first_name, last_name')
    .eq('id', contactId)
    .maybeSingle()

  if (!contact?.email) return jsonError('Contact not found')

  return performSend({
    user_id: userId,
    org_id: orgId,
    connection_id: connectionId,
    to_email: contact.email,
    to_name: [contact.first_name, contact.last_name].filter(Boolean).join(' ') || undefined,
    subject,
    body: htmlBody,
    contact_id: contactId,
    send_type: 'automation',
    tracking_enabled: trackingEnabled,
    is_test: isTest,
    workflow_run_id: workflowRunId,
    workflow_id: (run.workflow_id as string) ?? null,
    workflow_version_id: (run.workflow_version_id as string) ?? null,
    workflow_node_id: (body.workflow_node_id as string) ?? null,
  })
}

/** Compose-scheduled sends use kit_campaigns for dispatch but log as single/bulk. */
function campaignRowSendType(
  audience: unknown,
  name?: string | null
): 'single' | 'bulk' | 'campaign' {
  const aud = (audience ?? {}) as { origin?: string; compose_mode?: string }
  if (aud.origin === 'compose') {
    return aud.compose_mode === 'bulk' ? 'bulk' : 'single'
  }
  const n = (name ?? '').trim()
  if (n.startsWith('Scheduled bulk · ')) return 'bulk'
  if (n.startsWith('Scheduled · to ')) return 'single'
  return 'campaign'
}

// ---------------------------------------------------------------------------
// CAMPAIGN action: send a batch of emails to selected contacts
// ---------------------------------------------------------------------------

// Approval gate: returns an error response if the campaign requires approval
// but isn't in 'approved' state. Returns null when the send is allowed.
// Ownership is also validated here so a caller can't target another user's
// campaign even with a valid JWT of their own.
async function checkApprovalGate(
  userId: string,
  campaignId: string
): Promise<{ block: Response | null; campaign: Record<string, unknown> | null }> {
  const supabase = getSupabase()
  const { data: camp } = await supabase
    .from('kit_campaigns')
    .select('id, user_id, requires_approval, approval_status, status, scheduled_at, audience, subject, body, name')
    .eq('id', campaignId)
    .single()

  if (!camp) return { block: jsonError('Campaign not found', 404), campaign: null }
  if (camp.user_id !== userId) return { block: jsonError('Forbidden', 403), campaign: null }
  if (camp.requires_approval && camp.approval_status !== 'approved') {
    return {
      block: jsonError(
        `This campaign requires approval before sending (current: ${camp.approval_status}).`,
        403
      ),
      campaign: camp,
    }
  }
  return { block: null, campaign: camp }
}

async function handleCampaign(body: {
  user_id: string
  org_id: string
  connection_id: string
  campaign_id: string
  contact_ids: string[]
  subject: string
  subject_b?: string | null
  body_template: string
  body_b?: string | null
  ab_test_type?: 'subject' | 'subject_body' | null
  ab_strategy?: 'split_50_50' | 'sample_winner' | null
  ab_sample_size_pct?: number | null
  ab_winner_metric?: 'opens' | 'clicks' | null
  ab_winner_decide_after_hours?: number | null
  tracking_enabled?: boolean
  skip_approval_check?: boolean
  // When set, this run is the "winner-only" follow-up of a sample_winner test.
  // We only send the chosen variant to these contacts and never split.
  winner_only_variant?: 'A' | 'B' | null
}): Promise<Response> {
  const trackingEnabled = body.tracking_enabled !== false
  const supabase = getSupabase()

  // Resolve the campaign's full A/B shape from DB so callers don't have to
  // restate every field every time. Body params win when provided.
  const { data: campRow } = await supabase
    .from('kit_campaigns')
    .select(
      'name, audience, body_b, ab_test_type, ab_strategy, ab_sample_size_pct, ab_winner_metric, ab_winner_decide_at, ab_winner_variant, scheduled_at, sent_count, failed_count'
    )
    .eq('id', body.campaign_id)
    .maybeSingle()

  const rowSendType = campaignRowSendType(campRow?.audience, campRow?.name as string | undefined)

  const bodyB = body.body_b ?? campRow?.body_b ?? null
  const abTestType = (body.ab_test_type ?? campRow?.ab_test_type ?? null) as 'subject' | 'subject_body' | null
  const abStrategy = (body.ab_strategy ?? campRow?.ab_strategy ?? null) as 'split_50_50' | 'sample_winner' | null
  const abSampleSizePct = body.ab_sample_size_pct ?? campRow?.ab_sample_size_pct ?? null
  const abWinnerMetric = (body.ab_winner_metric ?? campRow?.ab_winner_metric ?? null) as 'opens' | 'clicks' | null

  if (!body.skip_approval_check) {
    const gate = await checkApprovalGate(body.user_id, body.campaign_id)
    if (gate.block) return gate.block
  }

  const includeMarketingFooter = rowSendType !== 'single'

  // Marketing footer address (CAN-SPAM) — bulk/campaign sends; compose singles skip the footer.
  const senderFooter = await loadSenderFooter(body.user_id)
  if (includeMarketingFooter && senderFooter.enabled && !senderFooter.html) {
    return senderAddressError()
  }
  const senderAddressHtml = includeMarketingFooter ? senderFooter.html : null

  // Enforce usage limits (S2) — reject if this campaign would blow the daily/monthly cap
  const usage = await getUsageCounts(body.user_id)
  if (usage.daily_sent >= DAILY_LIMIT) {
    return jsonError(`Daily limit reached (${usage.daily_sent}/${DAILY_LIMIT}). Try again tomorrow.`, 429)
  }
  if (usage.monthly_sent >= MONTHLY_LIMIT) {
    return jsonError(`Monthly limit reached (${usage.monthly_sent}/${MONTHLY_LIMIT}).`, 429)
  }
  const recipientCount = body.contact_ids.length
  if (usage.daily_sent + recipientCount > DAILY_LIMIT) {
    const remaining = DAILY_LIMIT - usage.daily_sent
    return jsonError(`Campaign would exceed daily limit. You have ${remaining} sends remaining today, but this campaign has ${recipientCount} recipients.`, 429)
  }
  if (usage.monthly_sent + recipientCount > MONTHLY_LIMIT) {
    const remaining = MONTHLY_LIMIT - usage.monthly_sent
    return jsonError(`Campaign would exceed monthly limit. You have ${remaining} sends remaining this month, but this campaign has ${recipientCount} recipients.`, 429)
  }

  const accessToken = await ensureFreshToken(body.connection_id)
  if (!accessToken) return jsonError('Could not get valid access token. Reconnect Gmail.')

  // Get sender email
  const { data: conn } = await supabase
    .from('kit_email_connections')
    .select('email_address')
    .eq('id', body.connection_id)
    .single()

  if (!conn) return jsonError('Connection not found')

  // Fetch contacts. Chunk the .in() so 10k+ contact lists don't blow past
  // PostgREST's URL length limit (anything beyond ~1k UUIDs may silently
  // truncate or 414).
  const CHUNK = 500
  type ContactRow = { id: string; email: string; first_name: string | null; last_name: string | null; company: string | null }
  const contacts: ContactRow[] = []
  for (let i = 0; i < body.contact_ids.length; i += CHUNK) {
    const slice = body.contact_ids.slice(i, i + CHUNK)
    const { data, error } = await supabase
      .from('kit_contacts')
      .select('id, email, first_name, last_name, company')
      .in('id', slice)
    if (error) return jsonError(`Failed to fetch contacts: ${error.message}`)
    if (data) contacts.push(...(data as ContactRow[]))
  }
  if (!contacts.length) return jsonError('No contacts found')

  // Filter out unsubscribed + suppressed contacts (chunk the .in()).
  const allEmailsLc = contacts.map((c) => c.email.toLowerCase())
  const blockedEmails = new Set<string>()
  for (let i = 0; i < allEmailsLc.length; i += CHUNK) {
    const slice = allEmailsLc.slice(i, i + CHUNK)
    const [{ data: unsubscribes }, { data: suppressions }] = await Promise.all([
      supabase
        .from('kit_email_unsubscribes')
        .select('email')
        .eq('user_id', body.user_id)
        .in('email', slice),
      supabase
        .from('kit_email_suppressions')
        .select('email')
        .eq('user_id', body.user_id)
        .in('email', slice),
    ])
    for (const u of unsubscribes ?? []) blockedEmails.add(u.email.toLowerCase())
    for (const s of suppressions ?? []) blockedEmails.add(s.email.toLowerCase())
  }

  const eligibleContacts = contacts.filter((c) => !blockedEmails.has(c.email.toLowerCase()))

  if (!eligibleContacts.length) {
    await supabase.from('kit_campaigns').update({ status: 'sent', sent_count: 0, failed_count: 0, total_recipients: 0 }).eq('id', body.campaign_id)
    return jsonOk({ campaign_id: body.campaign_id, status: 'sent', sent_count: 0, failed_count: 0, total: 0 })
  }

  // ---------------------------------------------------------------------
  // A/B sampling logic
  // ---------------------------------------------------------------------
  // The campaign can be in one of three modes:
  //   1. No A/B test          → send a single variant to everyone.
  //   2. split_50_50          → alternate A/B across the entire audience.
  //   3. sample_winner        → send A/B to N% (sample), then later resend
  //                              the winner to the remaining (100-N)%.
  //
  // For (3) the *first* invocation of handleCampaign hits this code path with
  // the full audience. We pick a random N% subset, mark the rest as
  // "withheld" (status=draft on kit_emails), and schedule a winner decision
  // by writing ab_winner_decide_at on the campaign. A later invocation with
  // winner_only_variant set will pick up the withheld contacts and send them
  // the chosen variant.
  const subjectB = body.subject_b?.trim() || null
  const isAbTest = !!abTestType && (
    (abTestType === 'subject' && !!subjectB) ||
    (abTestType === 'subject_body' && !!subjectB && !!bodyB)
  )

  // Decide which contacts get A, which get B, and which are withheld.
  type Slot = { contact: typeof eligibleContacts[number]; variant: 'A' | 'B' | null; withhold: boolean }
  let slots: Slot[]

  if (body.winner_only_variant) {
    // Winner-only follow-up — every contact gets the same variant.
    slots = eligibleContacts.map((c) => ({ contact: c, variant: body.winner_only_variant!, withhold: false }))
  } else if (isAbTest && abStrategy === 'sample_winner') {
    // Pick a random sample to receive A/B, withhold the rest.
    const samplePct = Math.min(95, Math.max(5, abSampleSizePct ?? 20))
    const sampleSize = Math.max(2, Math.floor(eligibleContacts.length * (samplePct / 100)))
    const shuffled = [...eligibleContacts].sort(() => Math.random() - 0.5)
    const sample = shuffled.slice(0, sampleSize)
    const rest = shuffled.slice(sampleSize)
    slots = [
      ...sample.map((c, i) => ({ contact: c, variant: (i % 2 === 0 ? 'A' : 'B') as 'A' | 'B', withhold: false })),
      ...rest.map((c) => ({ contact: c, variant: null, withhold: true })),
    ]
  } else if (isAbTest) {
    // 50/50 split across the whole audience.
    slots = eligibleContacts.map((c, i) => ({ contact: c, variant: (i % 2 === 0 ? 'A' : 'B') as 'A' | 'B', withhold: false }))
  } else {
    slots = eligibleContacts.map((c) => ({ contact: c, variant: null, withhold: false }))
  }

  const totalDispatchable = slots.filter((s) => !s.withhold).length

  // One batch id for this whole campaign dispatch call. Sample-winner sample
  // and the later winner-only follow-up each get their own (separate calls).
  const sendBatchId = crypto.randomUUID()

  // Update campaign status
  const campaignUpdate: Record<string, unknown> = {
    status: 'sending',
    total_recipients: eligibleContacts.length,
  }
  // For sample_winner runs, schedule the winner decision.
  if (!body.winner_only_variant && isAbTest && abStrategy === 'sample_winner') {
    const waitHours = Math.max(1, Math.min(72, body.ab_winner_decide_after_hours ?? 4))
    campaignUpdate.ab_winner_decide_at = new Date(Date.now() + waitHours * 3600_000).toISOString()
  }
  await supabase.from('kit_campaigns').update(campaignUpdate).eq('id', body.campaign_id)

  const now = new Date()
  const usageMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

  let sentCount = 0
  let failedCount = 0

  // ---------------------------------------------------------------------
  // Bulk insert all kit_emails rows in a single round-trip per status type,
  // instead of one INSERT per recipient. With 10k contacts this collapses
  // ~20k OneKit Supabase queries into 2.
  // ---------------------------------------------------------------------
  type BuiltSlot = {
    slot: typeof slots[number]
    toName: string | undefined
    personalizedSubject: string
    personalizedBody: string
  }
  const built: BuiltSlot[] = slots.map((slot) => {
    const { contact, variant } = slot
    const subjectTemplate = variant === 'B' ? subjectB! : body.subject
    const bodyTemplate = (variant === 'B' && bodyB) ? bodyB : body.body_template
    return {
      slot,
      toName: [contact.first_name, contact.last_name].filter(Boolean).join(' ') || undefined,
      personalizedSubject: replaceMergeFields(subjectTemplate, contact),
      personalizedBody: replaceMergeFields(bodyTemplate, contact),
    }
  })

  // Withheld rows (sample_winner sample step) — bulk insert as drafts. The
  // decide_ab_winner job picks them up later by status='draft' on the campaign.
  const withheldRows = built
    .filter((b) => b.slot.withhold)
    .map((b) => ({
      user_id: body.user_id,
      org_id: body.org_id,
      connection_id: body.connection_id,
      campaign_id: body.campaign_id,
      contact_id: b.slot.contact.id,
      to_email: b.slot.contact.email,
      to_name: b.toName ?? null,
      subject: b.personalizedSubject,
      body: b.personalizedBody,
      status: 'draft',
      send_type: rowSendType,
      tracking_enabled: trackingEnabled,
      variant: null,
      usage_month: usageMonth,
      send_batch_id: sendBatchId,
    }))
  if (withheldRows.length) {
    const { error: withheldErr } = await supabase.from('kit_emails').insert(withheldRows)
    if (withheldErr) {
      // Hard fail — losing the withheld audience silently was the whole bug
      // ("4-person test sends 2, remainder never goes out"). Surface it so
      // the user can re-run instead of waiting on a phantom decide step.
      console.error('[handleCampaign] withheld insert failed', withheldErr)
      await supabase
        .from('kit_campaigns')
        .update({ status: 'failed' })
        .eq('id', body.campaign_id)
      return jsonError(`Failed to stage A/B remainder: ${withheldErr.message}`, 500)
    }
  }

  // Dispatchable rows — bulk insert as queued, then send and update per row.
  const dispatchable = built.filter((b) => !b.slot.withhold)
  let dispatchableIds: (string | null)[] = []
  if (dispatchable.length) {
    const insertRows = dispatchable.map((b) => ({
      user_id: body.user_id,
      org_id: body.org_id,
      connection_id: body.connection_id,
      campaign_id: body.campaign_id,
      contact_id: b.slot.contact.id,
      to_email: b.slot.contact.email,
      to_name: b.toName ?? null,
      subject: b.personalizedSubject,
      body: b.personalizedBody,
      status: 'queued',
      send_type: rowSendType,
      tracking_enabled: trackingEnabled,
      variant: b.slot.variant,
      usage_month: usageMonth,
      send_batch_id: sendBatchId,
    }))
    const { data: insertedRows, error: bulkInsertError } = await supabase
      .from('kit_emails')
      .insert(insertRows)
      .select('id')
    if (bulkInsertError || !insertedRows) {
      return jsonError(`Failed to queue campaign emails: ${bulkInsertError?.message ?? 'unknown'}`)
    }
    dispatchableIds = insertedRows.map((r) => r.id)
  }

  for (let i = 0; i < dispatchable.length; i++) {
    const b = dispatchable[i]
    const emailRecordId = dispatchableIds[i]

    const result = await sendViaGmail(
      accessToken,
      conn.email_address,
      b.slot.contact.email,
      b.toName,
      b.personalizedSubject,
      b.personalizedBody,
      body.user_id,
      trackingEnabled && emailRecordId ? emailRecordId : undefined,
      trackingEnabled,
      senderAddressHtml,
      includeMarketingFooter,
    )

    if (emailRecordId) {
      await supabase
        .from('kit_emails')
        .update({
          status: result.error ? 'failed' : 'sent',
          gmail_message_id: result.messageId,
          error_message: result.error,
          sent_at: result.error ? null : new Date().toISOString()
        })
        .eq('id', emailRecordId)
    }

    if (result.error) {
      failedCount++
    } else {
      sentCount++
    }

    if (i < dispatchable.length - 1) {
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  // For sample_winner runs we deliberately leave the campaign in `sending`
  // state. A later `decide_ab_winner` action will flip it to sent (or finish
  // it if everyone has already received the winner).
  const isSampleRun = !body.winner_only_variant && isAbTest && abStrategy === 'sample_winner'

  let finalStatus: string
  if (isSampleRun) {
    finalStatus = 'sending'
  } else {
    finalStatus = failedCount === totalDispatchable && totalDispatchable > 0 ? 'failed' : 'sent'
  }

  const prevSent = body.winner_only_variant ? (campRow?.sent_count ?? 0) : 0
  const prevFailed = body.winner_only_variant ? (campRow?.failed_count ?? 0) : 0

  const finalUpdate: Record<string, unknown> = {
    status: finalStatus,
    sent_count: prevSent + sentCount,
    failed_count: prevFailed + failedCount,
  }
  if (!isSampleRun) {
    finalUpdate.sent_at = new Date().toISOString()
  }
  await supabase.from('kit_campaigns').update(finalUpdate).eq('id', body.campaign_id)

  return jsonOk({
    campaign_id: body.campaign_id,
    status: finalStatus,
    sent_count: sentCount,
    failed_count: failedCount,
    total: totalDispatchable,
    withheld: eligibleContacts.length - totalDispatchable,
  })
}

// ---------------------------------------------------------------------------
// Decide A/B winner (sample_winner strategy)
// ---------------------------------------------------------------------------
// Looks at open / click counts on the sample emails sent earlier, picks the
// best variant, then sends that variant to every kit_emails row that was
// withheld during the original sample run.
async function handleDecideAbWinner(body: {
  user_id: string
  org_id: string
  campaign_id: string
}): Promise<Response> {
  const supabase = getSupabase()

  if (!body.campaign_id) return jsonError('Missing campaign_id', 400)

  // select('*') so we don't 404 if the column list drifts (e.g. one
  // environment is missing a recently-added column — `.maybeSingle()`
  // returns null on PostgREST errors too, which previously masked the
  // real cause as "campaign not found").
  const { data: camp, error: campErr } = await supabase
    .from('kit_campaigns')
    .select('*')
    .eq('id', body.campaign_id)
    .maybeSingle()

  if (campErr) {
    console.error('[handleDecideAbWinner] lookup error', body.campaign_id, campErr)
    return jsonError(`Campaign lookup failed: ${campErr.message}`, 500)
  }
  if (!camp) {
    // Diagnostics: list what campaign rows DO exist for this user, so we can
    // tell whether the row was genuinely deleted or whether something else
    // is going on (encoding, mismatched org, etc.).
    const { data: userCamps, error: listErr } = await supabase
      .from('kit_campaigns')
      .select('id, name, status, ab_strategy, created_at')
      .eq('user_id', body.user_id)
      .order('created_at', { ascending: false })
      .limit(20)
    console.error('[handleDecideAbWinner] campaign row missing', {
      requested_id: body.campaign_id,
      user_id: body.user_id,
      org_id: body.org_id,
      list_error: listErr?.message,
      recent_user_campaigns: userCamps,
    })
    return jsonError(
      `Campaign ${body.campaign_id} no longer exists. It may have been deleted. ` +
      `(User has ${userCamps?.length ?? 0} other campaigns.)`,
      404,
    )
  }
  if (camp.user_id !== body.user_id) return jsonError('Forbidden', 403)
  if (camp.org_id != null && body.org_id != null && camp.org_id !== body.org_id) {
    return jsonError('Forbidden', 403)
  }
  if (camp.ab_strategy !== 'sample_winner') {
    return jsonError('Campaign is not a sample_winner A/B test', 400)
  }

  // Recovery path: if ab_winner_decided_at is set but kit_emails still has
  // unfinished rows for this campaign (queued or draft), re-attempt the
  // remainder send instead of returning early. This unsticks campaigns that
  // hit a transient failure on the first decide pass (Gmail token, usage cap)
  // and would otherwise be permanently stuck at "decided but rest never sent".
  if (camp.ab_winner_decided_at) {
    const { data: leftovers } = await supabase
      .from('kit_emails')
      .select('id')
      .eq('campaign_id', camp.id)
      .in('status', ['draft', 'queued'])
      .limit(1)
    if (!leftovers || leftovers.length === 0) {
      return jsonOk({ campaign_id: camp.id, winner: camp.ab_winner_variant, already_decided: true })
    }
    // Fall through into the resend logic below using the previously-chosen
    // winner. We re-personalize with that variant's template.
  }

  const metric = (camp.ab_winner_metric || 'opens') as 'opens' | 'clicks'

  // Count metric per variant on the sample (status != draft). select('*') avoids
  // PostgREST errors when optional columns differ across DBs.
  const { data: sampleEmails, error: sampleErr } = await supabase
    .from('kit_emails')
    .select('*')
    .eq('campaign_id', camp.id)
    .neq('status', 'draft')
    .not('variant', 'is', null)

  if (sampleErr) {
    console.error('[handleDecideAbWinner] sample load failed', sampleErr.message)
    return jsonError(`Failed to load sample emails: ${sampleErr.message}`, 500)
  }

  let aScore = 0
  let bScore = 0
  let aCount = 0
  let bCount = 0
  for (const e of sampleEmails ?? []) {
    const row = e as { variant?: string | null; is_opened?: boolean | null; click_count?: number | null }
    const opened = Boolean(row.is_opened)
    const clicks = row.click_count ?? 0
    if (row.variant === 'A') {
      aCount++
      aScore += metric === 'opens' ? (opened ? 1 : 0) : clicks
    } else if (row.variant === 'B') {
      bCount++
      bScore += metric === 'opens' ? (opened ? 1 : 0) : clicks
    }
  }

  // Tie or zero data → default to A (the canonical variant). If a winner was
  // previously chosen (recovery path), reuse it.
  const aRate = aCount ? aScore / aCount : 0
  const bRate = bCount ? bScore / bCount : 0
  const computedWinner: 'A' | 'B' = bRate > aRate ? 'B' : 'A'
  const winner: 'A' | 'B' = (camp.ab_winner_variant as 'A' | 'B' | null) ?? computedWinner
  const isTie = aScore === bScore
  const noData = aScore === 0 && bScore === 0

  // Atomic claim — only the first concurrent runner sets ab_winner_variant.
  // Prevents two ticks (client + cron) from double-sending the remainder. If
  // the column is already set (recovery from a prior failed attempt) we keep
  // going with that winner.
  if (!camp.ab_winner_variant) {
    const { data: claimed } = await supabase
      .from('kit_campaigns')
      .update({ ab_winner_variant: winner })
      .eq('id', camp.id)
      .is('ab_winner_variant', null)
      .select('id')
      .maybeSingle()
    if (!claimed) {
      // Lost the race — another runner has the lock. Bail and let it finish.
      return jsonOk({
        campaign_id: camp.id,
        winner,
        already_decided: false,
        dispatched: 0,
        note: 'Another dispatcher is already processing this winner.',
      })
    }
  }

  // Find every row that hasn't completed sending — withheld drafts AND any
  // rows that got stuck in 'queued' from a prior failed decide attempt. We
  // update them in place rather than deleting + reinserting — the previous
  // delete-first approach lost the audience permanently if handleCampaign
  // errored before its first insert (usage cap, Gmail token revoked, etc.).
  const { data: withheld } = await supabase
    .from('kit_emails')
    .select('id, contact_id, to_email, to_name')
    .eq('campaign_id', camp.id)
    .in('status', ['draft', 'queued'])

  if (!withheld || !withheld.length) {
    await supabase
      .from('kit_campaigns')
      .update({
        ab_winner_decided_at: new Date().toISOString(),
        status: 'sent',
        sent_at: new Date().toISOString(),
      })
      .eq('id', camp.id)
    return jsonOk({ campaign_id: camp.id, winner, dispatched: 0, tie: isTie, no_data: noData })
  }

  // Re-personalize each draft row with the winner template. We need contact
  // data for merge-field substitution.
  const contactIds = Array.from(new Set(withheld.map((w) => w.contact_id).filter(Boolean))) as string[]
  const CHUNK = 500
  type ContactRow = { id: string; email: string; first_name: string | null; last_name: string | null; company: string | null }
  const contactMap = new Map<string, ContactRow>()
  for (let i = 0; i < contactIds.length; i += CHUNK) {
    const slice = contactIds.slice(i, i + CHUNK)
    const { data } = await supabase
      .from('kit_contacts')
      .select('id, email, first_name, last_name, company')
      .in('id', slice)
    for (const c of (data as ContactRow[]) ?? []) contactMap.set(c.id, c)
  }

  const winnerSubjectTemplate = winner === 'B' && camp.subject_b ? camp.subject_b : camp.subject
  const winnerBodyTemplate = winner === 'B' && camp.body_b ? camp.body_b : camp.body

  // Enforce usage limits up front — a 8000-row remainder shouldn't blow past
  // the cap one row at a time.
  const usage = await getUsageCounts(camp.user_id as string)
  const remainingDaily = DAILY_LIMIT - usage.daily_sent
  const remainingMonthly = MONTHLY_LIMIT - usage.monthly_sent
  const sendableCount = Math.max(0, Math.min(withheld.length, remainingDaily, remainingMonthly))
  if (sendableCount === 0) {
    return jsonError(`Daily/monthly limit reached. Cannot send winner remainder right now.`, 429)
  }

  // Marketing footer address (CAN-SPAM) — winner remainder is a real send.
  const senderFooter = await loadSenderFooter(camp.user_id as string)
  if (senderFooter.enabled && !senderFooter.html) return senderAddressError()
  const senderAddressHtml = senderFooter.html

  // connection_id is NOT a column on kit_campaigns — it lives in
  // audience.connection_id (or for some legacy rows, nowhere at all).
  // Falling back to the user's most recent active connection covers
  // immediate sends that didn't snapshot the connection on the row.
  const audience = (camp.audience ?? {}) as { connection_id?: string }
  let connectionId = audience.connection_id ?? (camp.connection_id as string | undefined)
  if (!connectionId) {
    const { data: fallbackConn } = await supabase
      .from('kit_email_connections')
      .select('id')
      .eq('user_id', camp.user_id as string)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    connectionId = fallbackConn?.id
  }
  if (!connectionId) {
    return jsonError('No Gmail connection found for this campaign. Reconnect Gmail.', 400)
  }

  const accessToken = await ensureFreshToken(connectionId)
  if (!accessToken) {
    return jsonError('Could not get valid access token. Reconnect Gmail.')
  }
  const { data: conn } = await supabase
    .from('kit_email_connections')
    .select('email_address')
    .eq('id', connectionId)
    .single()
  if (!conn) return jsonError('Connection not found')

  let sentCount = 0
  let failedCount = 0

  // Winner remainder is conceptually a separate "send" — give it its own batch
  // id so automations watching for the winner-only audience don't also fire on
  // the original sample.
  const winnerBatchId = crypto.randomUUID()

  const toSend = withheld.slice(0, sendableCount)
  for (let i = 0; i < toSend.length; i++) {
    const row = toSend[i]
    const contact = row.contact_id ? contactMap.get(row.contact_id as string) : null
    const personalizedSubject = contact
      ? replaceMergeFields(winnerSubjectTemplate as string, contact)
      : (winnerSubjectTemplate as string)
    const personalizedBody = contact
      ? replaceMergeFields(winnerBodyTemplate as string, contact)
      : (winnerBodyTemplate as string)

    // Flip draft → queued *and* stamp the winner content in one update.
    // If we crash after this update but before Gmail send, the row stays
    // queued — picked up by a future retry path rather than lost.
    await supabase
      .from('kit_emails')
      .update({
        status: 'queued',
        variant: winner,
        subject: personalizedSubject,
        body: personalizedBody,
        send_batch_id: winnerBatchId,
      })
      .eq('id', row.id as string)

    const result = await sendViaGmail(
      accessToken,
      conn.email_address,
      row.to_email as string,
      (row.to_name as string | null) ?? undefined,
      personalizedSubject,
      personalizedBody,
      camp.user_id as string,
      row.id as string,
      true,
      senderAddressHtml,
    )

    await supabase
      .from('kit_emails')
      .update({
        status: result.error ? 'failed' : 'sent',
        gmail_message_id: result.messageId,
        error_message: result.error,
        sent_at: result.error ? null : new Date().toISOString(),
      })
      .eq('id', row.id as string)

    if (result.error) failedCount++
    else sentCount++

    if (i < toSend.length - 1) {
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  // Bump aggregate counters for the campaign card.
  const prevSent = (camp as { sent_count?: number }).sent_count ?? 0
  const prevFailed = (camp as { failed_count?: number }).failed_count ?? 0

  // If we hit a usage cap and only sent a portion, leave the campaign in
  // 'sending' so the next dispatcher tick (or admin cron) picks up remaining
  // draft rows on a future day.
  const stillDraft = withheld.length - toSend.length
  const finalStatus = stillDraft > 0 ? 'sending' : 'sent'
  const update: Record<string, unknown> = {
    sent_count: prevSent + sentCount,
    failed_count: prevFailed + failedCount,
    status: finalStatus,
  }
  if (finalStatus === 'sent') {
    update.ab_winner_decided_at = new Date().toISOString()
    update.sent_at = new Date().toISOString()
  }
  await supabase.from('kit_campaigns').update(update).eq('id', camp.id)

  return jsonOk({
    campaign_id: camp.id,
    winner,
    dispatched: sentCount,
    failed: failedCount,
    deferred: stillDraft,
    tie: isTie,
    no_data: noData,
  })
}

// Sample_winner campaigns need a follow-up call to pick the winner and send
// to withheld recipients. `dispatch_scheduled_admin` (pg_cron) always ran
// this, but `dispatch_scheduled` (client JWT) did not — so winner dispatch
// never ran unless cron was configured. This helper is used by both paths.
//
// Decides when:
//   • ab_winner_decide_at has passed (forced decision; ties → A), or
//   • early: every sample recipient has recorded the winning metric (all
//     opens, or all with at least one click) before that deadline.
async function processDueAbWinners(opts: { userId?: string; limit?: number }): Promise<number> {
  const supabase = getSupabase()
  let q = supabase
    .from('kit_campaigns')
    .select('id, user_id, org_id, ab_winner_decide_at, ab_winner_metric')
    .eq('ab_strategy', 'sample_winner')
    .is('ab_winner_decided_at', null)
    .not('ab_winner_decide_at', 'is', null)
    .eq('status', 'sending')

  if (opts.userId) q = q.eq('user_id', opts.userId)

  const { data: candidates } = await q.limit(opts.limit ?? 20)

  const now = Date.now()
  let winnersDecided = 0

  for (const c of candidates ?? []) {
    const decideAt = new Date(c.ab_winner_decide_at as string).getTime()
    let shouldDecide = now >= decideAt

    if (!shouldDecide) {
      const metric = ((c.ab_winner_metric as string) || 'opens') as 'opens' | 'clicks'
      const { data: sampleEmails, error: sampleErr } = await supabase
        .from('kit_emails')
        .select('*')
        .eq('campaign_id', c.id)
        .neq('status', 'draft')
        .not('variant', 'is', null)

      if (sampleErr) {
        console.error('[processDueAbWinners] sample load failed', c.id, sampleErr.message)
        continue
      }

      const rows = sampleEmails ?? []
      if (rows.length === 0) continue
      // Wait for the sample batch to fully finish sending before deciding.
      if (rows.some((e) => (e as { status?: string }).status === 'queued')) continue

      const terminalOutbound = rows.filter((e) => {
        const s = (e as { status?: string }).status
        return s === 'sent' || s === 'bounced'
      })
      if (!terminalOutbound.length) continue

      // Dwell time — give opens/clicks a chance to land before deciding.
      // 5 min is enough for fresh sends; we don't want to wait 30 min on a
      // tiny test where both recipients already responded.
      const sentTimes = terminalOutbound
        .map((e) => (e as { sent_at?: string | null }).sent_at)
        .filter((s): s is string => !!s)
        .map((s) => new Date(s).getTime())
      const lastSentAt = sentTimes.length ? Math.max(...sentTimes) : 0
      const dwellMs = now - lastSentAt
      if (dwellMs < 5 * 60_000) continue

      // Score each variant.
      let aScore = 0, bScore = 0, aCount = 0, bCount = 0
      for (const e of terminalOutbound) {
        const row = e as { variant?: string; is_opened?: boolean; click_count?: number }
        const hit = metric === 'opens' ? (row.is_opened ? 1 : 0) : (row.click_count ?? 0)
        if (row.variant === 'A') { aCount++; aScore += hit }
        else if (row.variant === 'B') { bCount++; bScore += hit }
      }
      // Need at least 1 terminal-outbound per variant — otherwise we have
      // no signal at all on one side.
      if (aCount < 1 || bCount < 1) continue

      // Path 1 (always available, including tiny samples): every recipient
      // has hit the metric. With 1A+1B both opened, that's enough — no
      // reason to make the user wait the full deadline.
      const everyHit = terminalOutbound.every((e) => {
        const row = e as { is_opened?: boolean; click_count?: number }
        return metric === 'opens'
          ? Boolean(row.is_opened)
          : (row.click_count ?? 0) > 0
      })
      if (everyHit) {
        shouldDecide = true
      }
      // Path 2 (larger samples only): one side has a clearly decisive lead.
      // Skip on small samples — a 1-of-3 vs 2-of-3 difference isn't real.
      else if (aCount >= 5 && bCount >= 5) {
        const aRate = aScore / aCount
        const bRate = bScore / bCount
        const winnerScore = Math.max(aScore, bScore)
        const winnerRate = Math.max(aRate, bRate)
        const loserRate = Math.min(aRate, bRate)
        const decisive =
          winnerScore >= 3 &&
          ((loserRate === 0 && winnerRate >= 0.2) ||
           (loserRate > 0 && winnerRate >= loserRate * 1.5))
        if (decisive) shouldDecide = true
      }
    }

    if (!shouldDecide) continue

    const res = await handleDecideAbWinner({
      user_id: c.user_id as string,
      org_id: c.org_id as string,
      campaign_id: c.id as string,
    })
    if (res.ok) winnersDecided++
    else console.error('processDueAbWinners: handleDecideAbWinner failed', c.id, res.status)
  }

  return winnersDecided
}

// ---------------------------------------------------------------------------
// BATCH action: send pre-merged emails (used by Option 1 client orchestrator)
// ---------------------------------------------------------------------------

const MAX_BATCH_SIZE = 100

async function handleBatch(body: {
  user_id: string
  org_id?: string | null
  connection_id: string
  campaign_id?: string | null
  bulk_send_id?: string | null
  send_type?: SendType
  tracking_enabled?: boolean
  emails: Array<{
    to_email: string
    to_name?: string
    subject: string
    body: string
    variant?: 'A' | 'B' | null
  }>
}): Promise<Response> {
  const supabase = getSupabase()

  if (!body.emails?.length) return jsonError('No emails provided')
  if (body.emails.length > MAX_BATCH_SIZE) {
    return jsonError(`Batch too large (${body.emails.length}). Max is ${MAX_BATCH_SIZE}.`)
  }

  const isBulk = !!body.bulk_send_id
  const sendType: SendType = body.send_type ?? (isBulk ? 'bulk' : 'campaign')
  const includeMarketingFooter = sendType !== 'single'
  const trackingEnabled = body.tracking_enabled !== false
  if (!isBulk && !body.campaign_id) {
    return jsonError('Either campaign_id or bulk_send_id must be provided')
  }

  // Approval gate for campaign-mode batches. Bulk has no campaign record and
  // is therefore outside the approval flow.
  if (!isBulk && body.campaign_id) {
    const gate = await checkApprovalGate(body.user_id, body.campaign_id)
    if (gate.block) return gate.block
  }

  // Marketing footer address (CAN-SPAM) — bulk + campaign batches are real sends.
  const senderFooter = await loadSenderFooter(body.user_id)
  if (includeMarketingFooter && senderFooter.enabled && !senderFooter.html) {
    return senderAddressError()
  }
  const senderAddressHtml = includeMarketingFooter ? senderFooter.html : null

  // Enforce usage limits
  const usage = await getUsageCounts(body.user_id)
  if (usage.daily_sent >= DAILY_LIMIT) {
    return jsonError(`Daily limit reached (${usage.daily_sent}/${DAILY_LIMIT}). Try again tomorrow.`, 429)
  }
  if (usage.monthly_sent >= MONTHLY_LIMIT) {
    return jsonError(`Monthly limit reached (${usage.monthly_sent}/${MONTHLY_LIMIT}).`, 429)
  }
  const remaining = Math.min(DAILY_LIMIT - usage.daily_sent, MONTHLY_LIMIT - usage.monthly_sent)
  if (body.emails.length > remaining) {
    return jsonError(`Batch of ${body.emails.length} exceeds remaining quota of ${remaining}. Reduce batch size.`, 429)
  }

  const accessToken = await ensureFreshToken(body.connection_id)
  if (!accessToken) return jsonError('Could not get valid access token. Reconnect Gmail.')

  const { data: conn } = await supabase
    .from('kit_email_connections')
    .select('email_address, org_id')
    .eq('id', body.connection_id)
    .single()

  if (!conn) return jsonError('Connection not found')

  // org_id is NOT NULL on kit_emails. Older callers (sendBulkBatch, retries)
  // didn't pass it; fall back to the connection's org_id so inserts don't fail.
  const orgId = body.org_id ?? (conn as { org_id?: string }).org_id ?? null
  if (!orgId) return jsonError('Could not resolve org for batch send')

  // Bulk unsubscribe + suppression check (chunked to stay under URL limits).
  const allEmails = body.emails.map(e => e.to_email.toLowerCase())
  const BLOCK_CHUNK = 500
  const unsubSet = new Set<string>()
  for (let i = 0; i < allEmails.length; i += BLOCK_CHUNK) {
    const slice = allEmails.slice(i, i + BLOCK_CHUNK)
    const [{ data: unsubscribes }, { data: suppressions }] = await Promise.all([
      supabase
        .from('kit_email_unsubscribes')
        .select('email')
        .eq('user_id', body.user_id)
        .in('email', slice),
      supabase
        .from('kit_email_suppressions')
        .select('email')
        .eq('user_id', body.user_id)
        .in('email', slice),
    ])
    for (const u of unsubscribes ?? []) unsubSet.add(u.email.toLowerCase())
    for (const s of suppressions ?? []) unsubSet.add(s.email.toLowerCase())
  }

  const now = new Date()
  const usageMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

  let sentCount = 0
  let failedCount = 0
  let skippedCount = 0

  // Bulk duplicate pre-check: one query for the whole batch instead of one per
  // recipient. With 5k+ audience batches this was the dominant source of
  // OneKit Supabase load (a single 5k campaign send was generating ~15k DB
  // round-trips: dup-check + insert + update per row).
  const dupCheckQuery = supabase
    .from('kit_emails')
    .select('to_email')
    .eq('status', 'sent')
    .in('to_email', allEmails)
  const { data: alreadySent } = await (isBulk
    ? dupCheckQuery.eq('bulk_send_id', body.bulk_send_id!)
    : dupCheckQuery.eq('campaign_id', body.campaign_id!))
  const sentSet = new Set((alreadySent ?? []).map(r => r.to_email.toLowerCase()))

  type Pending = { addr: string; email: typeof body.emails[number] }
  const pending: Pending[] = []
  for (const email of body.emails) {
    const addr = email.to_email?.trim().toLowerCase()
    if (!addr || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) {
      skippedCount++
      continue
    }
    if (unsubSet.has(addr) || sentSet.has(addr)) {
      skippedCount++
      continue
    }
    pending.push({ addr, email })
  }

  // One batch id for the whole bulk/campaign batch call.
  const sendBatchId = crypto.randomUUID()

  // Bulk insert all queued rows in a single round-trip. Order is preserved by
  // PostgREST so we can index back into `pending` for the update step below.
  let insertedIds: (string | null)[] = []
  if (pending.length) {
    const insertRows = pending.map(({ addr, email }) => ({
      user_id: body.user_id,
      org_id: orgId,
      connection_id: body.connection_id,
      campaign_id: isBulk ? null : body.campaign_id,
      bulk_send_id: isBulk ? body.bulk_send_id : null,
      send_type: sendType,
      tracking_enabled: trackingEnabled,
      to_email: addr,
      to_name: email.to_name ?? null,
      subject: email.subject,
      body: email.body,
      variant: email.variant ?? null,
      status: 'queued',
      usage_month: usageMonth,
      send_batch_id: sendBatchId,
    }))

    const { data: insertedRows, error: bulkInsertError } = await supabase
      .from('kit_emails')
      .insert(insertRows)
      .select('id')

    if (bulkInsertError || !insertedRows) {
      return jsonError(`Failed to queue emails: ${bulkInsertError?.message ?? 'unknown'}`)
    }
    insertedIds = insertedRows.map(r => r.id)
  }

  for (let i = 0; i < pending.length; i++) {
    const { addr, email } = pending[i]
    const emailRecordId = insertedIds[i]
    if (!emailRecordId) {
      failedCount++
      continue
    }

    const result = await sendViaGmail(
      accessToken,
      conn.email_address,
      addr,
      email.to_name,
      email.subject,
      email.body,
      body.user_id,
      trackingEnabled ? emailRecordId : undefined,
      trackingEnabled,
      senderAddressHtml,
      includeMarketingFooter,
    )

    await supabase
      .from('kit_emails')
      .update({
        status: result.error ? 'failed' : 'sent',
        gmail_message_id: result.messageId,
        error_message: result.error,
        sent_at: result.error ? null : new Date().toISOString(),
      })
      .eq('id', emailRecordId)

    if (result.error) {
      failedCount++
    } else {
      sentCount++
    }

    // 200ms delay between sends
    await new Promise(r => setTimeout(r, 200))
  }

  // Additive update — only for campaign sends (bulk has no campaign row).
  if (!isBulk && (sentCount > 0 || failedCount > 0)) {
    const { data: current } = await supabase
      .from('kit_campaigns')
      .select('sent_count, failed_count')
      .eq('id', body.campaign_id!)
      .single()

    if (current) {
      await supabase
        .from('kit_campaigns')
        .update({
          sent_count: (current.sent_count ?? 0) + sentCount,
          failed_count: (current.failed_count ?? 0) + failedCount,
        })
        .eq('id', body.campaign_id!)
    }
  }

  return jsonOk({
    campaign_id: body.campaign_id ?? null,
    bulk_send_id: body.bulk_send_id ?? null,
    sent_count: sentCount,
    failed_count: failedCount,
    skipped_count: skippedCount,
  })
}

// ---------------------------------------------------------------------------
// USAGE: get monthly email count for rate limiting
// ---------------------------------------------------------------------------

async function handleUsage(userId: string): Promise<Response> {
  const counts = await getUsageCounts(userId)
  return jsonOk({
    ...counts,
    monthly_limit: MONTHLY_LIMIT,
    daily_limit: DAILY_LIMIT
  })
}

// ---------------------------------------------------------------------------
// SCHEDULE action: create a scheduled campaign row. The campaign will be
// executed by the dispatcher when `scheduled_at` passes.
// ---------------------------------------------------------------------------

async function handleScheduleCampaign(body: {
  user_id: string
  org_id: string
  connection_id: string
  /** Wizard draft id — promote in place instead of inserting a second row. */
  campaign_id?: string
  name: string
  subject: string
  body: string
  scheduled_at: string
  contact_ids: string[]
  tracking_enabled?: boolean
  requires_approval?: boolean
  subject_b?: string | null
  body_b?: string | null
  preheader?: string | null
  editor_type?: 'rich' | 'html' | 'dnd'
  body_schema?: Record<string, unknown> | null
  body_schema_b?: Record<string, unknown> | null
  ab_test_type?: 'subject' | 'subject_body' | null
  ab_strategy?: 'split_50_50' | 'sample_winner' | null
  ab_sample_size_pct?: number | null
  ab_winner_metric?: 'opens' | 'clicks' | null
  compose_mode?: 'single' | 'bulk'
}): Promise<Response> {
  const supabase = getSupabase()

  const scheduledAt = new Date(body.scheduled_at)
  if (Number.isNaN(scheduledAt.getTime())) return jsonError('Invalid scheduled_at')
  if (scheduledAt.getTime() < Date.now() + 30_000) {
    return jsonError('scheduled_at must be at least 30 seconds in the future')
  }

  if (!body.contact_ids?.length) return jsonError('No recipients provided')
  if (!body.name?.trim() || !body.subject?.trim()) {
    return jsonError('Campaign name and subject are required')
  }

  const needsMarketingFooter = body.compose_mode !== 'single'

  // Block at schedule time too, so the error surfaces before the send fires.
  if (needsMarketingFooter) {
    const f = await loadSenderFooter(body.user_id)
    if (f.enabled && !f.html) return senderAddressError()
  }

  const audience: Record<string, unknown> = {
    source_type: 'manual',
    contact_ids: body.contact_ids,
    connection_id: body.connection_id,
    tracking_enabled: body.tracking_enabled !== false,
  }
  const composeMode = body.compose_mode as 'single' | 'bulk' | undefined
  if (composeMode === 'single' || composeMode === 'bulk') {
    audience.origin = 'compose'
    audience.compose_mode = composeMode
  }

  // If the caller asked for approval, the campaign is saved as 'draft' with
  // pending approval — it will NOT dispatch at scheduled_at until approved.
  const requiresApproval = body.requires_approval === true
  const status = requiresApproval ? 'draft' : 'scheduled'
  const approvalFields = requiresApproval
    ? {
        requires_approval: true,
        approval_status: 'pending',
        approval_requested_at: new Date().toISOString(),
      }
    : {}

  const rowPayload: Record<string, unknown> = {
    name: body.name.trim(),
    subject: body.subject,
    subject_b: body.subject_b || null,
    body: body.body,
    body_b: body.body_b ?? null,
    preheader: body.preheader ?? null,
    editor_type: body.editor_type ?? 'rich',
    body_schema: body.body_schema ?? null,
    body_schema_b: body.body_schema_b ?? null,
    ab_test_type: body.ab_test_type ?? null,
    ab_strategy: body.ab_strategy ?? null,
    ab_sample_size_pct: body.ab_sample_size_pct ?? null,
    ab_winner_metric: body.ab_winner_metric ?? null,
    status,
    scheduled_at: scheduledAt.toISOString(),
    total_recipients: body.contact_ids.length,
    audience,
    ...approvalFields,
  }

  if (body.campaign_id) {
    const { data: existing, error: selErr } = await supabase
      .from('kit_campaigns')
      .select('id, status, user_id')
      .eq('id', body.campaign_id)
      .single()
    if (selErr || !existing) return jsonError('Campaign not found', 404)
    if (existing.user_id !== body.user_id) return jsonError('Forbidden', 403)
    if (existing.status !== 'draft') {
      return jsonError('Only draft campaigns can be scheduled this way')
    }
    const { data, error } = await supabase
      .from('kit_campaigns')
      .update(rowPayload)
      .eq('id', body.campaign_id)
      .select('*')
      .single()
    if (error) return jsonError(`Failed to schedule: ${error.message}`)
    return jsonOk({ campaign: data })
  }

  const insertRow: Record<string, unknown> = {
    user_id: body.user_id,
    org_id: body.org_id,
    ...rowPayload,
  }

  const { data, error } = await insertKitCampaignCompatible(supabase, insertRow)

  if (error) return jsonError(`Failed to schedule: ${error.message}`)
  return jsonOk({ campaign: data })
}

// Create a campaign in pending-approval state. Audience is stored on the row
// so that, after approval, a later call to send_approved knows exactly who
// to email (and whether to send now or schedule for a later time).
async function handleSubmitForApproval(body: {
  user_id: string
  org_id: string
  connection_id: string
  name: string
  subject: string
  subject_b?: string | null
  body: string
  body_b?: string | null
  preheader?: string | null
  editor_type?: 'rich' | 'html' | 'dnd'
  body_schema?: Record<string, unknown> | null
  body_schema_b?: Record<string, unknown> | null
  ab_test_type?: 'subject' | 'subject_body' | null
  ab_strategy?: 'split_50_50' | 'sample_winner' | null
  ab_sample_size_pct?: number | null
  ab_winner_metric?: 'opens' | 'clicks' | null
  contact_ids: string[]
  scheduled_at?: string | null
  tracking_enabled?: boolean
}): Promise<Response> {
  const supabase = getSupabase()

  if (!body.contact_ids?.length) return jsonError('No recipients provided')
  if (!body.name?.trim() || !body.subject?.trim()) {
    return jsonError('Campaign name and subject are required')
  }

  let scheduledAtIso: string | null = null
  if (body.scheduled_at) {
    const at = new Date(body.scheduled_at)
    if (Number.isNaN(at.getTime())) return jsonError('Invalid scheduled_at')
    if (at.getTime() < Date.now() + 30_000) {
      return jsonError('scheduled_at must be at least 30 seconds in the future')
    }
    scheduledAtIso = at.toISOString()
  }

  const audience = {
    source_type: 'manual',
    contact_ids: body.contact_ids,
    connection_id: body.connection_id,
    tracking_enabled: body.tracking_enabled !== false,
  }

  const insertRow: Record<string, unknown> = {
    user_id: body.user_id,
    org_id: body.org_id,
    name: body.name.trim(),
    subject: body.subject,
    subject_b: body.subject_b?.trim() || null,
    body: body.body,
    body_b: body.body_b ?? null,
    preheader: body.preheader ?? null,
    editor_type: body.editor_type ?? 'rich',
    body_schema: body.body_schema ?? null,
    body_schema_b: body.body_schema_b ?? null,
    ab_test_type: body.ab_test_type ?? null,
    ab_strategy: body.ab_strategy ?? null,
    ab_sample_size_pct: body.ab_sample_size_pct ?? null,
    ab_winner_metric: body.ab_winner_metric ?? null,
    status: 'draft',
    scheduled_at: scheduledAtIso,
    total_recipients: body.contact_ids.length,
    audience,
    requires_approval: true,
    approval_status: 'pending',
    approval_requested_at: new Date().toISOString(),
  }

  const { data, error } = await insertKitCampaignCompatible(supabase, insertRow)

  if (error) return jsonError(`Failed to submit: ${error.message}`)
  return jsonOk({ campaign: data })
}

// Post-approval send. Respects scheduled_at if set (flips to 'scheduled'),
// otherwise fires the send path immediately.
async function handleSendApproved(body: {
  user_id: string
  campaign_id: string
}): Promise<Response> {
  const supabase = getSupabase()

  const { data: camp } = await supabase
    .from('kit_campaigns')
    .select('*')
    .eq('id', body.campaign_id)
    .single()

  if (!camp) return jsonError('Campaign not found', 404)
  if (camp.user_id !== body.user_id) return jsonError('Forbidden', 403)
  if (camp.approval_status !== 'approved') {
    return jsonError(`Campaign is not approved (status: ${camp.approval_status})`, 409)
  }
  if (camp.status !== 'draft') {
    return jsonError(`Campaign is already ${camp.status}`, 409)
  }

  const audience = (camp.audience ?? {}) as {
    source_type?: string
    contact_ids?: string[]
    connection_id?: string
    tracking_enabled?: boolean
  }
  if (audience.source_type !== 'manual' || !audience.contact_ids?.length || !audience.connection_id) {
    return jsonError('Campaign has no valid audience to send to')
  }

  // Scheduled approval: flip to 'scheduled' and let the dispatcher pick it up.
  if (camp.scheduled_at) {
    const at = new Date(camp.scheduled_at).getTime()
    if (at > Date.now()) {
      await supabase.from('kit_campaigns')
        .update({ status: 'scheduled' })
        .eq('id', body.campaign_id)
      return jsonOk({ status: 'scheduled', scheduled_at: camp.scheduled_at })
    }
  }

  // Immediate send. skip_approval_check because we already validated.
  return await handleCampaign({
    user_id: body.user_id,
    org_id: (camp as { org_id: string }).org_id,
    connection_id: audience.connection_id,
    campaign_id: body.campaign_id,
    contact_ids: audience.contact_ids,
    subject: camp.subject as string,
    subject_b: camp.subject_b ?? null,
    body_template: camp.body as string,
    tracking_enabled: audience.tracking_enabled !== false,
    skip_approval_check: true,
  })
}

// Reschedule or cancel. `scheduled_at = null` cancels back to draft.
async function handleUpdateSchedule(body: {
  user_id: string
  campaign_id: string
  scheduled_at: string | null
}): Promise<Response> {
  const supabase = getSupabase()

  const { data: camp } = await supabase
    .from('kit_campaigns')
    .select('status, user_id')
    .eq('id', body.campaign_id)
    .single()

  if (!camp || camp.user_id !== body.user_id) return jsonError('Campaign not found', 404)
  if (camp.status !== 'scheduled' && camp.status !== 'draft') {
    return jsonError(`Cannot reschedule a ${camp.status} campaign`)
  }

  if (body.scheduled_at === null) {
    await supabase.from('kit_campaigns')
      .update({ status: 'draft', scheduled_at: null })
      .eq('id', body.campaign_id)
    return jsonOk({ status: 'draft' })
  }

  const at = new Date(body.scheduled_at)
  if (Number.isNaN(at.getTime()) || at.getTime() < Date.now() + 30_000) {
    return jsonError('scheduled_at must be at least 30 seconds in the future')
  }

  await supabase.from('kit_campaigns')
    .update({ status: 'scheduled', scheduled_at: at.toISOString() })
    .eq('id', body.campaign_id)

  return jsonOk({ status: 'scheduled', scheduled_at: at.toISOString() })
}

// ---------------------------------------------------------------------------
// DISPATCH: pick up any scheduled campaigns whose time has arrived and run
// them via the same path as immediate sends. Intended to be called on a
// cadence (pg_cron / external scheduler / manual poll). Safe to call often —
// the WHERE clause + atomic UPDATE ensures each campaign is claimed once.
// ---------------------------------------------------------------------------

// Cross-user variant invoked by pg_cron via service-role key. Iterates every
// due scheduled campaign, regardless of owner. Auth check happens in the
// router (service role JWT required) before we get here.
// ---------------------------------------------------------------------------
// SCHEDULED PREBUILT EMAILS
// ---------------------------------------------------------------------------
// Used when a campaign's audience is an external Supabase / CSV source. The
// client pages through the source at schedule time, builds personalized
// {to_email, subject, body} per recipient, and stages them directly into
// `kit_emails` as `status='scheduled'`. The cron at fire time just reads
// those rows and sends them — no `kit_contacts` mirror, no fire-time fetch
// from the customer's external Supabase (whose anon key the server can't
// access). The campaign row stores `audience.source_type='prebuilt'` so the
// dispatcher knows which path to take.

async function handleCreateScheduledPrebuilt(body: {
  user_id: string
  org_id: string
  connection_id: string
  /** Wizard draft id — promote in place instead of inserting a second row. */
  campaign_id?: string
  name: string
  subject: string
  subject_b?: string | null
  body: string
  body_b?: string | null
  preheader?: string | null
  editor_type?: 'rich' | 'html' | 'dnd'
  body_schema?: Record<string, unknown> | null
  body_schema_b?: Record<string, unknown> | null
  ab_test_type?: 'subject' | 'subject_body' | null
  scheduled_at: string
  total_recipients: number
  tracking_enabled?: boolean
}): Promise<Response> {
  const supabase = getSupabase()

  const scheduledAt = new Date(body.scheduled_at)
  if (Number.isNaN(scheduledAt.getTime())) return jsonError('Invalid scheduled_at')
  if (scheduledAt.getTime() < Date.now() + 30_000) {
    return jsonError('scheduled_at must be at least 30 seconds in the future')
  }
  if (!body.name?.trim() || !body.subject?.trim()) {
    return jsonError('Campaign name and subject are required')
  }

  // Block at schedule time too, so the error surfaces before the send fires.
  {
    const f = await loadSenderFooter(body.user_id)
    if (f.enabled && !f.html) return senderAddressError()
  }

  const audience = {
    source_type: 'prebuilt',
    connection_id: body.connection_id,
    tracking_enabled: body.tracking_enabled !== false,
  }

  const rowPayload: Record<string, unknown> = {
    name: body.name.trim(),
    subject: body.subject,
    subject_b: body.subject_b || null,
    body: body.body,
    body_b: body.body_b ?? null,
    preheader: body.preheader ?? null,
    editor_type: body.editor_type ?? 'rich',
    body_schema: body.body_schema ?? null,
    body_schema_b: body.body_schema_b ?? null,
    ab_test_type: body.ab_test_type ?? null,
    // Streaming path supports split_50_50 only — the client pre-decides
    // variants per row when staging.
    ab_strategy: body.ab_test_type ? 'split_50_50' : null,
    status: 'scheduled',
    scheduled_at: scheduledAt.toISOString(),
    total_recipients: body.total_recipients,
    audience,
  }

  if (body.campaign_id) {
    const { data: existing, error: selErr } = await supabase
      .from('kit_campaigns')
      .select('id, status, user_id')
      .eq('id', body.campaign_id)
      .single()
    if (selErr || !existing) return jsonError('Campaign not found', 404)
    if (existing.user_id !== body.user_id) return jsonError('Forbidden', 403)
    if (existing.status !== 'draft') {
      return jsonError('Only draft campaigns can be scheduled this way')
    }
    const { error } = await supabase
      .from('kit_campaigns')
      .update(rowPayload)
      .eq('id', body.campaign_id)
    if (error) return jsonError(`Failed to schedule: ${error.message}`)
    return jsonOk({ campaign_id: body.campaign_id })
  }

  const insertRow: Record<string, unknown> = {
    user_id: body.user_id,
    org_id: body.org_id,
    ...rowPayload,
  }

  const { data, error } = await insertKitCampaignCompatible(supabase, insertRow)

  const campaignId = data?.id as string | undefined
  if (error || !campaignId) return jsonError(`Failed to schedule: ${error?.message ?? 'unknown'}`)
  return jsonOk({ campaign_id: campaignId })
}

async function handleStageScheduledEmails(body: {
  user_id: string
  org_id: string
  connection_id: string
  campaign_id: string
  tracking_enabled?: boolean
  emails: Array<{
    to_email: string
    to_name?: string
    subject: string
    body: string
    variant?: 'A' | 'B' | null
  }>
}): Promise<Response> {
  const supabase = getSupabase()

  if (!body.emails?.length) return jsonOk({ staged: 0 })

  // Verify the caller owns this campaign before staging rows under it.
  const { data: camp } = await supabase
    .from('kit_campaigns')
    .select('user_id, status')
    .eq('id', body.campaign_id)
    .maybeSingle()
  if (!camp) return jsonError('Campaign not found', 404)
  if (camp.user_id !== body.user_id) return jsonError('Forbidden', 403)
  if (camp.status !== 'scheduled') {
    return jsonError(`Cannot stage rows on a ${camp.status} campaign`)
  }

  const now = new Date()
  const usageMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const trackingEnabled = body.tracking_enabled !== false

  // One batch id for all rows staged from this scheduled-campaign call.
  const stageBatchId = crypto.randomUUID()

  const rows = body.emails
    .map((e) => {
      const addr = e.to_email?.trim().toLowerCase()
      if (!addr || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return null
      return {
        user_id: body.user_id,
        org_id: body.org_id,
        connection_id: body.connection_id,
        campaign_id: body.campaign_id,
        to_email: addr,
        to_name: e.to_name ?? null,
        subject: e.subject,
        body: e.body,
        variant: e.variant ?? null,
        status: 'scheduled',
        send_type: 'campaign',
        tracking_enabled: trackingEnabled,
        usage_month: usageMonth,
        send_batch_id: stageBatchId,
      }
    })
    .filter((r): r is NonNullable<typeof r> => !!r)

  if (!rows.length) return jsonOk({ staged: 0 })

  const { error } = await supabase.from('kit_emails').insert(rows)
  if (error) return jsonError(`Failed to stage emails: ${error.message}`)
  return jsonOk({ staged: rows.length })
}

async function dispatchPrebuiltCampaign(
  camp: Record<string, unknown>,
  connectionId: string,
  trackingEnabled: boolean,
): Promise<void> {
  const supabase = getSupabase()
  const campaignId = camp.id as string
  const userId = camp.user_id as string

  const accessToken = await ensureFreshToken(connectionId)
  if (!accessToken) {
    await supabase.from('kit_campaigns').update({ status: 'failed' }).eq('id', campaignId)
    return
  }
  const { data: conn } = await supabase
    .from('kit_email_connections')
    .select('email_address')
    .eq('id', connectionId)
    .single()
  if (!conn) {
    await supabase.from('kit_campaigns').update({ status: 'failed' }).eq('id', campaignId)
    return
  }

  // Marketing footer address (CAN-SPAM). If the footer is enabled but the
  // address was removed after scheduling, fail the campaign rather than
  // dispatch non-compliant mail. If the user turned the footer off, send with
  // no footer.
  const senderFooter = await loadSenderFooter(userId)
  if (senderFooter.enabled && !senderFooter.html) {
    await supabase.from('kit_campaigns').update({ status: 'failed' }).eq('id', campaignId)
    return
  }
  const senderAddressHtml = senderFooter.html

  // Read staged rows in pages so a 100k-row scheduled campaign doesn't try to
  // load everything into memory at once.
  const PAGE = 500
  let sentCount = 0
  let failedCount = 0
  let from = 0
  // We fetch+send in pages until none remain.
  while (true) {
    const { data: rows } = await supabase
      .from('kit_emails')
      .select('id, to_email, to_name, subject, body')
      .eq('campaign_id', campaignId)
      .eq('status', 'scheduled')
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1)

    if (!rows || rows.length === 0) break

    for (const row of rows) {
      const result = await sendViaGmail(
        accessToken,
        conn.email_address,
        row.to_email as string,
        (row.to_name as string | null) ?? undefined,
        row.subject as string,
        row.body as string,
        userId,
        trackingEnabled ? (row.id as string) : undefined,
        trackingEnabled,
        senderAddressHtml,
      )

      await supabase
        .from('kit_emails')
        .update({
          status: result.error ? 'failed' : 'sent',
          gmail_message_id: result.messageId,
          error_message: result.error,
          sent_at: result.error ? null : new Date().toISOString(),
        })
        .eq('id', row.id as string)

      if (result.error) failedCount++
      else sentCount++

      await new Promise((r) => setTimeout(r, 200))
    }

    if (rows.length < PAGE) break
    from += PAGE
  }

  await supabase
    .from('kit_campaigns')
    .update({
      status: failedCount > 0 && sentCount === 0 ? 'failed' : 'sent',
      sent_at: new Date().toISOString(),
      sent_count: sentCount,
      failed_count: failedCount,
    })
    .eq('id', campaignId)
}

async function handleDispatchScheduledAdmin(): Promise<Response> {
  const supabase = getSupabase()

  const { data: due } = await supabase
    .from('kit_campaigns')
    .select('*')
    .eq('status', 'scheduled')
    .is('dispatched_at', null)
    .lte('scheduled_at', new Date().toISOString())
    .limit(50)

  let dispatched = 0
  for (const camp of due ?? []) {
    const { data: claimed } = await supabase
      .from('kit_campaigns')
      .update({ dispatched_at: new Date().toISOString(), status: 'sending' })
      .eq('id', camp.id)
      .is('dispatched_at', null)
      .select('id')
      .single()

    if (!claimed) continue

    const audience = (camp.audience ?? {}) as {
      source_type?: string
      contact_ids?: string[]
      connection_id?: string
      tracking_enabled?: boolean
    }

    // Prebuilt audience: emails were staged into kit_emails at schedule time
    // (no kit_contacts mirror, no fire-time external Supabase fetch). Just
    // read them and send.
    if (audience.source_type === 'prebuilt' && audience.connection_id) {
      await dispatchPrebuiltCampaign(camp, audience.connection_id, audience.tracking_enabled !== false)
      dispatched++
      continue
    }

    if (audience.source_type !== 'manual' || !audience.contact_ids?.length || !audience.connection_id) {
      await supabase.from('kit_campaigns')
        .update({ status: 'failed' })
        .eq('id', camp.id)
      continue
    }

    await handleCampaign({
      user_id: camp.user_id,
      org_id: (camp as { org_id: string }).org_id,
      connection_id: audience.connection_id,
      campaign_id: camp.id,
      contact_ids: audience.contact_ids,
      subject: camp.subject as string,
      subject_b: (camp as { subject_b?: string | null }).subject_b ?? null,
      body_template: camp.body as string,
      body_b: (camp as { body_b?: string | null }).body_b ?? null,
      ab_test_type: (camp as { ab_test_type?: 'subject' | 'subject_body' | null }).ab_test_type ?? null,
      ab_strategy: (camp as { ab_strategy?: 'split_50_50' | 'sample_winner' | null }).ab_strategy ?? null,
      ab_sample_size_pct: (camp as { ab_sample_size_pct?: number | null }).ab_sample_size_pct ?? null,
      ab_winner_metric: (camp as { ab_winner_metric?: 'opens' | 'clicks' | null }).ab_winner_metric ?? null,
      tracking_enabled: audience.tracking_enabled !== false,
      skip_approval_check: true,
    })
    dispatched++
  }

  const winnersDecided = await processDueAbWinners({ limit: 50 })

  return jsonOk({ dispatched, winners_decided: winnersDecided })
}

// ---------------------------------------------------------------------------
// RETRY: re-send a single kit_emails row that previously failed. Creates a
// fresh row so history is preserved. Caller must own the original row.
// ---------------------------------------------------------------------------

async function handleRetryEmail(body: {
  user_id: string
  email_id: string
}): Promise<Response> {
  const supabase = getSupabase()

  const { data: orig } = await supabase
    .from('kit_emails')
    .select('*')
    .eq('id', body.email_id)
    .single()

  if (!orig) return jsonError('Email not found', 404)
  if (orig.user_id !== body.user_id) return jsonError('Forbidden', 403)
  if (orig.status !== 'failed') return jsonError(`Cannot retry a ${orig.status} email`)

  return await handleSend({
    user_id: body.user_id,
    connection_id: orig.connection_id,
    to_email: orig.to_email,
    to_name: orig.to_name ?? undefined,
    subject: orig.subject,
    body: orig.body,
    contact_id: orig.contact_id ?? undefined,
    send_type: orig.send_type,
    tracking_enabled: orig.tracking_enabled !== false,
  })
}

// ---------------------------------------------------------------------------
// RESEND TO NON-OPENERS: returns the contact_ids from a parent campaign whose
// emails were sent, tracking was on, and is_opened=false. The client opens
// Compose prefilled with this list (parent_campaign_id is set when the new
// campaign is later created via schedule/send).
// ---------------------------------------------------------------------------

async function handleResendNonOpeners(body: {
  user_id: string
  campaign_id: string
}): Promise<Response> {
  const supabase = getSupabase()

  const { data: camp } = await supabase
    .from('kit_campaigns')
    .select('id, user_id')
    .eq('id', body.campaign_id)
    .single()
  if (!camp) return jsonError('Campaign not found', 404)
  if (camp.user_id !== body.user_id) return jsonError('Forbidden', 403)

  const { data: nonOpeners } = await supabase
    .from('kit_emails')
    .select('contact_id, to_email')
    .eq('campaign_id', body.campaign_id)
    .eq('status', 'sent')
    .eq('tracking_enabled', true)
    .eq('is_opened', false)
    .eq('is_test', false)

  const contactIds = (nonOpeners ?? [])
    .map(r => r.contact_id)
    .filter((id): id is string => !!id)

  return jsonOk({
    contact_ids: contactIds,
    count: contactIds.length,
    non_contact_count: (nonOpeners?.length ?? 0) - contactIds.length,
  })
}

async function handleDispatchScheduled(authedUserId: string): Promise<Response> {
  const supabase = getSupabase()

  // Only dispatch this user's campaigns — avoids needing admin auth for a
  // cross-tenant runner. A platform-level dispatcher can use a service key
  // call directly.
  const { data: due } = await supabase
    .from('kit_campaigns')
    .select('*')
    .eq('user_id', authedUserId)
    .eq('status', 'scheduled')
    .is('dispatched_at', null)
    .lte('scheduled_at', new Date().toISOString())
    .limit(5)

  let dispatched = 0
  for (const camp of due ?? []) {
    // Claim: atomic update guards against a second dispatcher picking the
    // same row. If another runner already claimed it, the update affects 0
    // rows and we skip.
    const { data: claimed } = await supabase
      .from('kit_campaigns')
      .update({ dispatched_at: new Date().toISOString(), status: 'sending' })
      .eq('id', camp.id)
      .is('dispatched_at', null)
      .select('id')
      .single()

    if (!claimed) continue

    const audience = (camp.audience ?? {}) as {
      source_type?: string
      contact_ids?: string[]
      connection_id?: string
      tracking_enabled?: boolean
    }

    // Prebuilt audience: emails were staged into kit_emails at schedule time
    // (no kit_contacts mirror). Just read them and send. Mirrors the admin
    // dispatcher so the client tick path doesn't kill these campaigns.
    if (audience.source_type === 'prebuilt' && audience.connection_id) {
      await dispatchPrebuiltCampaign(camp, audience.connection_id, audience.tracking_enabled !== false)
      dispatched++
      continue
    }

    if (audience.source_type !== 'manual' || !audience.contact_ids?.length || !audience.connection_id) {
      await supabase.from('kit_campaigns')
        .update({ status: 'failed' })
        .eq('id', camp.id)
      continue
    }

    // Reuse the same send path as an immediate campaign send.
    await handleCampaign({
      user_id: authedUserId,
      org_id: (camp as { org_id: string }).org_id,
      connection_id: audience.connection_id,
      campaign_id: camp.id,
      contact_ids: audience.contact_ids,
      subject: camp.subject as string,
      subject_b: (camp as { subject_b?: string | null }).subject_b ?? null,
      body_template: camp.body as string,
      body_b: (camp as { body_b?: string | null }).body_b ?? null,
      ab_test_type: (camp as { ab_test_type?: 'subject' | 'subject_body' | null }).ab_test_type ?? null,
      ab_strategy: (camp as { ab_strategy?: 'split_50_50' | 'sample_winner' | null }).ab_strategy ?? null,
      ab_sample_size_pct: (camp as { ab_sample_size_pct?: number | null }).ab_sample_size_pct ?? null,
      ab_winner_metric: (camp as { ab_winner_metric?: 'opens' | 'clicks' | null }).ab_winner_metric ?? null,
      tracking_enabled: audience.tracking_enabled !== false,
    })
    dispatched++
  }

  const winnersDecided = await processDueAbWinners({ userId: authedUserId })

  return jsonOk({ dispatched, winners_decided: winnersDecided })
}

// ---------------------------------------------------------------------------
// BOUNCE DETECTION: scan the user's Gmail inbox for Delivery Status
// Notifications (DSNs) from mailer-daemon/postmaster, extract the failed
// recipient addresses, and mark the matching kit_emails rows as 'bounced'.
//
// Gmail flags a hard-bounced send via an inbound message with the header
// `X-Failed-Recipients: <addr>` (RFC 3464). We also fall back to parsing the
// snippet if that header is absent, and match by most recent sent email to
// that recipient within the last 14 days. All updates are idempotent — a row
// already 'bounced' is untouched, and we only bump campaign.bounced_count
// when the update actually transitions a row from 'sent' to 'bounced'.
// ---------------------------------------------------------------------------

interface BounceMatch {
  failedEmails: string[]
  dsnMessageId: string
  reason: string
  date: string
}

async function fetchGmailBounceDsns(accessToken: string): Promise<BounceMatch[]> {
  // Cast a wide net: DSNs can come from `mailer-daemon@googlemail.com`,
  // postmaster addresses, or random gateways. `in:anywhere` also searches
  // spam/trash because some domains route DSNs there. Limit to 30d so
  // repeated scans stay cheap.
  const query = encodeURIComponent(
    'in:anywhere newer_than:30d (from:mailer-daemon OR from:postmaster OR subject:"Delivery Status Notification" OR subject:"Undelivered Mail" OR subject:"failure notice" OR subject:"Mail Delivery Subsystem" OR subject:"could not be delivered" OR subject:"Returned mail")'
  )
  const listRes = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=100`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  )
  if (!listRes.ok) {
    const text = await listRes.text().catch(() => '')
    console.error('Gmail search failed', listRes.status, text.slice(0, 200))
    return []
  }

  const listData = (await listRes.json()) as { messages?: { id: string }[] }
  const ids = (listData.messages ?? []).map(m => m.id)
  if (ids.length === 0) return []

  const emailRegex = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g
  const results: BounceMatch[] = []

  for (const id of ids) {
    const msgRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=X-Failed-Recipients&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=From`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    )
    if (!msgRes.ok) continue

    const msg = (await msgRes.json()) as {
      snippet?: string
      payload?: { headers?: { name: string; value: string }[] }
    }
    const headers = msg.payload?.headers ?? []
    const getHeader = (n: string) =>
      headers.find(h => h.name.toLowerCase() === n.toLowerCase())?.value ?? ''

    const subject = getHeader('Subject') || 'Delivery failure'
    const date = getHeader('Date')
    const failedHeader = getHeader('X-Failed-Recipients')

    let failedEmails: string[] = []
    if (failedHeader) {
      failedEmails = failedHeader
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(s => s.includes('@'))
    } else {
      // Fallback: scan the snippet for email addresses. Gmail's snippet
      // usually contains a line like "The email account that you tried to
      // reach does not exist. … <user@example.com>".
      const snippet = msg.snippet ?? ''
      const found = snippet.match(emailRegex) ?? []
      // Exclude the sender's own address from the From header so we don't
      // match the "your message to X" sender.
      const from = (getHeader('From').match(emailRegex) ?? [''])[0].toLowerCase()
      failedEmails = [...new Set(
        found.map(e => e.toLowerCase()).filter(e => e !== from && !e.includes('mailer-daemon') && !e.includes('postmaster'))
      )]
    }

    if (failedEmails.length === 0) continue

    results.push({
      failedEmails,
      dsnMessageId: id,
      reason: subject.slice(0, 300),
      date: date || new Date().toISOString(),
    })
  }

  return results
}

async function handleCheckBounces(body: {
  user_id: string
  org_id: string
  connection_id: string
}): Promise<Response> {
  const supabase = getSupabase()

  const { data: conn } = await supabase
    .from('kit_email_connections')
    .select('id, user_id, org_id, email_address')
    .eq('id', body.connection_id)
    .single()
  if (!conn) return jsonError('Connection not found', 404)
  if (conn.user_id !== body.user_id) return jsonError('Forbidden', 403)
  if (conn.org_id && conn.org_id !== body.org_id) return jsonError('Forbidden', 403)

  const accessToken = await ensureFreshToken(body.connection_id)
  if (!accessToken) return jsonError('Failed to refresh Gmail token', 401)

  const bounces = await fetchGmailBounceDsns(accessToken)
  if (bounces.length === 0) {
    return jsonOk({
      scanned: 0,
      newly_bounced: 0,
      total_bounces: 0,
      unmatched_addresses: [],
      debug: 'No DSN messages found in Gmail for last 30 days.',
    })
  }

  // Flatten to (email, reason, date) tuples, dedupe per address (keep newest).
  const byEmail = new Map<string, { reason: string; date: string }>()
  for (const b of bounces) {
    const ts = Date.parse(b.date) || Date.now()
    for (const addr of b.failedEmails) {
      const cur = byEmail.get(addr)
      const curTs = cur ? Date.parse(cur.date) || 0 : 0
      if (!cur || ts > curTs) byEmail.set(addr, { reason: b.reason, date: b.date })
    }
  }

  let newlyBounced = 0
  const campaignDeltas = new Map<string, number>()
  const unmatched: string[] = []
  const cutoffIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()

  for (const [addr, info] of byEmail.entries()) {
    // Find the most recent successful send to this recipient in this org.
    // `ilike` because Gmail's DSN always lowercases, but the stored to_email
    // may have mixed case depending on how the user typed it.
    const { data: candidate } = await supabase
      .from('kit_emails')
      .select('id, campaign_id')
      .eq('org_id', body.org_id)
      .ilike('to_email', addr)
      .in('status', ['sent', 'failed'])
      .gte('created_at', cutoffIso)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (!candidate) {
      unmatched.push(addr)
      continue
    }

    const { data: updated } = await supabase
      .from('kit_emails')
      .update({
        status: 'bounced',
        bounced_at: new Date().toISOString(),
        error_message: `Bounced: ${info.reason}`,
      })
      .eq('id', candidate.id)
      .neq('status', 'bounced')
      .select('id, campaign_id')
      .maybeSingle()

    if (!updated) continue

    newlyBounced++
    if (updated.campaign_id) {
      campaignDeltas.set(updated.campaign_id, (campaignDeltas.get(updated.campaign_id) ?? 0) + 1)
    }
  }

  // Bump each affected campaign's bounced_count by the delta.
  for (const [campaignId, delta] of campaignDeltas.entries()) {
    const { data: camp } = await supabase
      .from('kit_campaigns')
      .select('bounced_count')
      .eq('id', campaignId)
      .single()
    if (!camp) continue
    await supabase
      .from('kit_campaigns')
      .update({ bounced_count: (camp.bounced_count ?? 0) + delta })
      .eq('id', campaignId)
  }

  return jsonOk({
    scanned: bounces.length,
    newly_bounced: newlyBounced,
    total_bounces: byEmail.size,
    unmatched_addresses: unmatched,
  })
}

// ===========================================================================
// Main router
// ===========================================================================

Deno.serve(async (req) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: CORS_HEADERS })
  }

  if (req.method !== 'POST') return jsonError('Method not allowed', 405)

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return jsonError('Invalid JSON body')
  }

  const action = body.action as string | undefined
  if (!action) return jsonError('Missing action')

  // Service-role-only action: pg_cron dispatcher. Accepts the service-role
  // key in Authorization (or x-user-jwt) and bypasses user JWT validation.
  if (action === 'dispatch_scheduled_admin') {
    const authHeader = req.headers.get('Authorization') ?? req.headers.get('authorization')
    const token = authHeader?.replace(/^Bearer\s+/i, '').trim()
    if (!token || token !== SUPABASE_SERVICE_KEY) {
      return jsonError('Unauthorized: admin dispatch requires service-role key', 401)
    }
    await ensureCronVaultSecrets(getSupabase(), SUPABASE_URL, SUPABASE_SERVICE_KEY)
    return handleDispatchScheduledAdmin()
  }

  if (action === 'send_automation_admin') {
    const authHeader = req.headers.get('Authorization') ?? req.headers.get('authorization')
    const token = authHeader?.replace(/^Bearer\s+/i, '').trim()
    if (!token || token !== SUPABASE_SERVICE_KEY) {
      return jsonError('Unauthorized: automation send requires service-role key', 401)
    }
    return handleSendAutomationAdmin(body)
  }

  if (action === 'send_transactional_admin') {
    const authHeader = req.headers.get('Authorization') ?? req.headers.get('authorization')
    const token = authHeader?.replace(/^Bearer\s+/i, '').trim()
    if (!token || token !== SUPABASE_SERVICE_KEY) {
      return jsonError('Unauthorized: admin transactional send requires service-role key', 401)
    }
    return handleSendTransactionalAdmin(body)
  }

  // S1: Validate JWT and bind body.user_id to the authenticated user to
  // prevent user impersonation via the body payload.
  const userJwtHeader = req.headers.get('x-user-jwt') ?? req.headers.get('X-User-Jwt')
  const authHeader = req.headers.get('Authorization') ?? req.headers.get('authorization')
  const token = userJwtHeader?.trim() || authHeader?.replace(/^Bearer\s+/i, '').trim()
  if (!token) return jsonError('Unauthorized: missing bearer token', 401)

  const { data: userData, error: authError } = await getSupabase().auth.getUser(token)
  if (authError || !userData?.user) return jsonError('Unauthorized', 401)
  const authedUserId = userData.user.id

  const bodyUserId = body.user_id as string | undefined
  if (bodyUserId && bodyUserId !== authedUserId) {
    return jsonError('user_id does not match authenticated user', 403)
  }
  body.user_id = authedUserId

  const orgId = body.org_id as string | undefined
  if (!orgId) return jsonError('Missing org_id')
  const membership = await verifyOrgMembership(authedUserId, orgId)
  if (!membership) return jsonError('Forbidden: not a member of this org', 403)

  switch (action) {
    case 'send':
      return handleSend(body as Parameters<typeof handleSend>[0])

    case 'send_transactional':
      return handleSendTransactional(body)

    case 'campaign':
      return handleCampaign(body as Parameters<typeof handleCampaign>[0])

    case 'batch':
      return handleBatch(body as Parameters<typeof handleBatch>[0])

    case 'usage':
      return handleUsage(authedUserId)

    case 'schedule_campaign':
      return handleScheduleCampaign(body as Parameters<typeof handleScheduleCampaign>[0])

    case 'create_scheduled_prebuilt':
      return handleCreateScheduledPrebuilt(body as Parameters<typeof handleCreateScheduledPrebuilt>[0])

    case 'stage_scheduled_emails':
      return handleStageScheduledEmails(body as Parameters<typeof handleStageScheduledEmails>[0])

    case 'update_schedule':
      return handleUpdateSchedule(body as Parameters<typeof handleUpdateSchedule>[0])

    case 'dispatch_scheduled':
      return handleDispatchScheduled(authedUserId)

    case 'submit_for_approval':
      return handleSubmitForApproval(body as Parameters<typeof handleSubmitForApproval>[0])

    case 'send_approved':
      return handleSendApproved(body as Parameters<typeof handleSendApproved>[0])

    case 'retry_email':
      return handleRetryEmail(body as Parameters<typeof handleRetryEmail>[0])

    case 'resend_non_openers':
      return handleResendNonOpeners(body as Parameters<typeof handleResendNonOpeners>[0])

    case 'check_bounces':
      return handleCheckBounces(body as Parameters<typeof handleCheckBounces>[0])

    case 'decide_ab_winner':
      return handleDecideAbWinner(body as Parameters<typeof handleDecideAbWinner>[0])

    // Diagnostic: report whether a campaign id resolves to a row, plus a
    // listing of the user's recent campaigns. Useful when "Pick winner now"
    // returns 404 and we need to know if the row is genuinely missing or if
    // something else is happening.
    case 'debug_campaign_lookup': {
      const supabase = getSupabase()
      const id = body.campaign_id as string | undefined
      const direct = id
        ? await supabase.from('kit_campaigns').select('id, user_id, org_id, status, ab_strategy, ab_test_type, ab_winner_decide_at, ab_winner_decided_at, ab_winner_variant, ab_sample_size_pct, sent_count, failed_count, total_recipients, name, created_at, updated_at').eq('id', id).maybeSingle()
        : null
      // Pull every kit_emails row for this campaign so we can see what state
      // each recipient is in (sample vs withheld vs sent vs failed).
      const emails = id
        ? await supabase.from('kit_emails').select('id, to_email, status, variant, sent_at, error_message, contact_id, is_opened, click_count').eq('campaign_id', id).order('created_at', { ascending: true })
        : null
      const list = await supabase
        .from('kit_campaigns')
        .select('id, name, status, ab_strategy, created_at')
        .eq('user_id', authedUserId)
        .order('created_at', { ascending: false })
        .limit(20)
      return jsonOk({
        requested_id: id ?? null,
        found: !!direct?.data,
        direct_row: direct?.data ?? null,
        direct_error: direct?.error?.message ?? null,
        emails: emails?.data ?? [],
        emails_error: emails?.error?.message ?? null,
        emails_count_by_status: (() => {
          const acc: Record<string, number> = {}
          for (const e of (emails?.data ?? []) as { status: string }[]) acc[e.status] = (acc[e.status] ?? 0) + 1
          return acc
        })(),
        recent_campaigns: list.data ?? [],
        recent_error: list.error?.message ?? null,
      })
    }

    default:
      return jsonError('Invalid action.')
  }
})

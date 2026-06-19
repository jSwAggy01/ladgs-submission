// Supabase Edge Function: email-oauth
// Handles Gmail OAuth: auth redirect, callback (token exchange), token refresh, disconnect.
// Reuses GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (same as YouTube OAuth).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

const GOOGLE_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') ?? ''
const GOOGLE_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') ?? ''

const CALLBACK_URL = `${SUPABASE_URL}/functions/v1/email-oauth?action=callback`

const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'
// Sign-in scopes only — avoids pairing a non-sign-in scope with sign-in (checkbox UI).
const GMAIL_SIGNIN_SCOPES = 'openid https://www.googleapis.com/auth/userinfo.email'

function mergeGrantedScopes(existing: string | null | undefined, incoming: string): string {
  const set = new Set(
    `${existing ?? ''} ${incoming}`.trim().split(/\s+/).filter(Boolean)
  )
  return [...set].join(' ')
}

function hasGmailSendScope(scopeString: string): boolean {
  return scopeString.includes(GMAIL_SEND_SCOPE)
}

// ---------------------------------------------------------------------------
// OAuth completion redirects (shown in browser after OAuth redirect)
// ---------------------------------------------------------------------------

const OAUTH_CALLBACK_PAGE = 'https://onekit.co/oauth/callback'

function successRedirect(): Response {
  const url = `${OAUTH_CALLBACK_PAGE}#status=success&platform=${encodeURIComponent('Gmail')}`
  return Response.redirect(url, 302)
}

function errorRedirect(msg: string): Response {
  const url = `${OAUTH_CALLBACK_PAGE}#status=error&msg=${encodeURIComponent(msg)}`
  return Response.redirect(url, 302)
}

function redirect(url: string): Response {
  return new Response(null, { status: 302, headers: { Location: url } })
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey'
}

function jsonOk(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  })
}

function jsonError(msg: string, status = 400): Response {
  return new Response(JSON.stringify({ error: msg }), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  })
}

// ---------------------------------------------------------------------------
// State encoding (same pattern as repurpose-oauth)
// ---------------------------------------------------------------------------

function base64UrlEncode(buf: Uint8Array): string {
  let binary = ''
  for (const b of buf) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function encodeState(data: Record<string, string>): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(data)))
}

function decodeState(raw: string): Record<string, string> | null {
  try {
    let b64 = raw.replace(/-/g, '+').replace(/_/g, '/')
    const pad = b64.length % 4
    if (pad) b64 += '='.repeat(4 - pad)
    const decoded = atob(b64)
    return JSON.parse(decoded) as Record<string, string>
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Auth helper: verify a Supabase access token and return user_id.
// Accepts the token from Authorization header OR a `token` query param
// (needed for browser-redirect flows where headers can't be set).
// ---------------------------------------------------------------------------

async function verifyUser(req: Request, url: URL): Promise<{ userId: string } | { error: string }> {
  let token = ''

  const authHeader = req.headers.get('Authorization')
  if (authHeader?.startsWith('Bearer ')) {
    token = authHeader.slice(7)
  }

  if (!token) {
    token = url.searchParams.get('token') ?? ''
  }

  if (!token) {
    return { error: 'Missing authentication token' }
  }

  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
  const { data, error } = await sb.auth.getUser(token)
  if (error || !data.user) {
    return { error: 'Invalid or expired token' }
  }

  return { userId: data.user.id }
}

async function verifyOrgMembership(
  userId: string,
  orgId: string
): Promise<{ role: string } | null> {
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
  const { data } = await sb
    .from('kit_organization_members')
    .select('role')
    .eq('org_id', orgId)
    .eq('user_id', userId)
    .maybeSingle()
  return data
}

// ---------------------------------------------------------------------------
// AUTH: redirect user to Google consent screen
// ---------------------------------------------------------------------------

function authGmail(
  userId: string,
  orgId: string,
  opts: { sendOnly?: boolean; priorGranted?: string; loginHint?: string } = {}
): Response {
  if (!GOOGLE_CLIENT_ID) return jsonError('Google credentials not configured', 500)

  const scope = opts.sendOnly ? GMAIL_SEND_SCOPE : GMAIL_SIGNIN_SCOPES
  const state: Record<string, string> = {
    user_id: userId,
    org_id: orgId,
    leg: opts.sendOnly ? 'send' : 'signin'
  }
  if (opts.priorGranted) state.prior_granted = opts.priorGranted

  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: CALLBACK_URL,
    response_type: 'code',
    scope,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state: encodeState(state)
  })

  // Second leg (send permission): keep the account they just approved on leg 1.
  // Without login_hint Google often shows the account picker again.
  const hint = opts.loginHint?.trim()
  if (hint) params.set('login_hint', hint)

  return redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`)
}

// ---------------------------------------------------------------------------
// CALLBACK: exchange code for tokens, fetch email, store connection
// ---------------------------------------------------------------------------

async function callbackGmail(url: URL): Promise<Response> {
  // If Google returned an explicit error (e.g. user denied), surface it.
  const oauthError = url.searchParams.get('error')
  if (oauthError) {
    if (oauthError === 'access_denied') {
      return errorRedirect(
        'OneKit needs permission to send emails on your behalf. ' +
        'Please try again and make sure to grant the requested permissions.'
      )
    }
    return errorRedirect(`Google returned an error: ${oauthError}`)
  }

  const code = url.searchParams.get('code')
  const stateRaw = url.searchParams.get('state')
  if (!code || !stateRaw) return errorRedirect('Missing code or state')

  const stateData = decodeState(stateRaw)
  if (!stateData?.user_id) return errorRedirect('Invalid state')

  // Exchange code for tokens
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: CALLBACK_URL,
      grant_type: 'authorization_code'
    })
  })

  const tokens = (await tokenRes.json()) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    scope?: string
  }

  if (!tokenRes.ok || !tokens.access_token) return errorRedirect('Token exchange failed')

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)

  const { data: existingConn } = await supabase
    .from('kit_email_connections')
    .select('email_address, refresh_token, granted_scopes')
    .eq('user_id', stateData.user_id)
    .maybeSingle()

  const grantedScopes = mergeGrantedScopes(
    stateData.prior_granted ?? existingConn?.granted_scopes,
    tokens.scope ?? ''
  )
  const hasSendScope = hasGmailSendScope(grantedScopes)
  const isSendLeg = stateData.leg === 'send'

  // Fetch user's email address (sign-in leg); send-only leg reuses stored email.
  let emailAddress = existingConn?.email_address ?? ''
  if (!isSendLeg) {
    const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    })
    const userInfo = (await userInfoRes.json()) as { email?: string }
    emailAddress = userInfo?.email ?? ''
  }
  if (!emailAddress) return errorRedirect('Could not retrieve Gmail address')

  // Store in kit_email_connections (upsert on user_id + email_address).
  // We save the connection even when the send scope is missing so the Email
  // settings can detect it and show a clear "reconnect & grant permission"
  // warning instead of failing silently at send time.
  const { error } = await supabase.from('kit_email_connections').upsert(
    {
      user_id: stateData.user_id,
      org_id: stateData.org_id,
      provider: 'gmail',
      email_address: emailAddress,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? existingConn?.refresh_token ?? '',
      granted_scopes: grantedScopes,
      token_expires_at: tokens.expires_in
        ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
        : null
    },
    { onConflict: 'user_id,email_address' }
  )

  if (error) return errorRedirect(`Failed to save connection: ${error.message}`)

  // First leg done — immediately request send-only consent (no optional checkbox).
  if (!hasSendScope && !isSendLeg) {
    return authGmail(stateData.user_id, stateData.org_id, {
      sendOnly: true,
      priorGranted: grantedScopes,
      loginHint: emailAddress,
    })
  }

  if (!hasSendScope) {
    return errorRedirect(
      'You\'re signed in, but Google didn\'t give OneKit permission to send email yet. ' +
      'Go back to OneKit and choose Connect again to approve sending.'
    )
  }

  return successRedirect()
}

// ---------------------------------------------------------------------------
// REFRESH: get a new access token using the refresh token
// ---------------------------------------------------------------------------

async function refreshToken(connectionId: string): Promise<Response> {
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)

  const { data: conn, error: fetchError } = await supabase
    .from('kit_email_connections')
    .select('refresh_token')
    .eq('id', connectionId)
    .single()

  if (fetchError || !conn?.refresh_token) return jsonError('Connection not found or no refresh token')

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

  if (!tokenRes.ok || !tokens.access_token) return jsonError('Token refresh failed')

  await supabase
    .from('kit_email_connections')
    .update({
      access_token: tokens.access_token,
      token_expires_at: tokens.expires_in
        ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
        : null
    })
    .eq('id', connectionId)

  return jsonOk({ access_token: tokens.access_token })
}

// ---------------------------------------------------------------------------
// DISCONNECT: revoke token + delete connection
// ---------------------------------------------------------------------------

async function disconnectGmail(userId: string): Promise<Response> {
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)

  const { data: conn } = await supabase
    .from('kit_email_connections')
    .select('id, access_token')
    .eq('user_id', userId)
    .maybeSingle()

  if (conn?.access_token) {
    try {
      await fetch(
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(conn.access_token)}`,
        { method: 'POST' }
      )
    } catch {
      // Best-effort revocation
    }
  }

  // Delete the connection row entirely (unlike repurpose which marks as revoked)
  const { error } = await supabase
    .from('kit_email_connections')
    .delete()
    .eq('user_id', userId)

  if (error) return jsonError('Failed to disconnect')
  return jsonOk({ disconnected: true })
}


// ===========================================================================
// Main router
// ===========================================================================

Deno.serve(async (req) => {
  const url = new URL(req.url)
  const action = url.searchParams.get('action')

  // CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: CORS_HEADERS })
  }

  // AUTH: redirect to Google consent screen
  if (action === 'auth') {
    const authResult = await verifyUser(req, url)
    if ('error' in authResult) return jsonError(authResult.error, 401)
    const orgId = url.searchParams.get('org_id')
    if (!orgId) return jsonError('Missing org_id')
    const membership = await verifyOrgMembership(authResult.userId, orgId)
    if (!membership) return jsonError('Forbidden: not a member of this org', 403)
    const sendOnly = url.searchParams.get('send_only') === '1'
    let loginHint: string | undefined
    if (sendOnly) {
      const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
      const { data: conn } = await sb
        .from('kit_email_connections')
        .select('email_address')
        .eq('user_id', authResult.userId)
        .maybeSingle()
      loginHint = conn?.email_address ?? undefined
    }
    return authGmail(authResult.userId, orgId, { sendOnly, loginHint })
  }

  // CALLBACK: exchange code for tokens
  if (action === 'callback') {
    return callbackGmail(url)
  }

  // REFRESH: get new access token
  if (action === 'refresh') {
    if (req.method !== 'POST') return jsonError('Method not allowed', 405)
    const authResult = await verifyUser(req, url)
    if ('error' in authResult) return jsonError(authResult.error, 401)
    let body: Record<string, unknown>
    try {
      body = (await req.json()) as Record<string, unknown>
    } catch {
      return jsonError('Invalid JSON body')
    }
    const connectionId = body.connection_id as string | undefined
    if (!connectionId) return jsonError('Missing connection_id')
    return refreshToken(connectionId)
  }

  // DISCONNECT: revoke + delete
  if (action === 'disconnect') {
    if (req.method !== 'POST') return jsonError('Method not allowed', 405)
    const authResult = await verifyUser(req, url)
    if ('error' in authResult) return jsonError(authResult.error, 401)
    return disconnectGmail(authResult.userId)
  }

  return jsonError('Missing or invalid action. Expected: auth, callback, refresh, disconnect')
})

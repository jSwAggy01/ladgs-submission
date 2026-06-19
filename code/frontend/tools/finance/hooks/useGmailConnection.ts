import { useState, useEffect, useCallback } from 'react'
import { supabase, getValidSession } from '@/lib/supabase'
import { usePolling } from '@/hooks/usePolling'
import { useOrg } from '@/context/OrgContext'

export interface GmailConnection {
  id: string
  user_id: string
  org_id: string
  email_address: string
  created_at: string
  // Scopes Google actually granted. Null on legacy rows created before we
  // tracked this — those are assumed send-capable so we don't false-alarm
  // working connections.
  granted_scopes: string | null
}

// Mirrors the Email tool's send-scope logic (tools/email/types.ts) so the
// E-Signatures tool can detect "signed in, but can't send" without depending
// on that tool's module.
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'

export function connectionCanSend(connection: GmailConnection | null): boolean {
  if (!connection) return false
  if (connection.granted_scopes == null) return true
  return connection.granted_scopes.includes(GMAIL_SEND_SCOPE)
}

// Module-level cache so switching pages (each renders its own PageHeader
// → its own useGmailConnection) doesn't reset `connection` to null and
// flicker "Connect Gmail" before the network round-trip lands. The cache
// only stores the most recently seen value per userId; mutations
// (connect/disconnect) update it so a follow-up mount sees the latest.
const connectionCache = new Map<string, GmailConnection | null>()

async function fetchConnection(userId: string): Promise<GmailConnection | null> {
  const { data, error } = await supabase
    .from('kit_email_connections')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle()
  if (error) return null
  return data as GmailConnection | null
}

async function revokeConnection(): Promise<void> {
  const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string
  const session = await getValidSession()
  if (!session?.access_token) throw new Error('No session')
  await fetch(`${supabaseUrl}/functions/v1/email-oauth?action=disconnect`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      apikey: import.meta.env.VITE_SUPABASE_ANON_KEY as string,
    },
  })
}

export function useGmailConnection(userId: string | null) {
  const { currentOrg } = useOrg()
  // Seed from the module cache so a tab switch shows the previously-known
  // connection instantly. First-ever mount has no cache entry → both
  // values default to "loading, no connection", same as before.
  const hasCachedEntry = !!userId && connectionCache.has(userId)
  const [connection, setConnection] = useState<GmailConnection | null>(
    hasCachedEntry ? (connectionCache.get(userId as string) ?? null) : null,
  )
  // Only show as loading if we actually have nothing to display. If the
  // cache has an answer, the chip can render immediately while we
  // revalidate in the background.
  const [loading, setLoading] = useState<boolean>(!!userId && !hasCachedEntry)
  const [connecting, setConnecting] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)

  const refresh = useCallback(async () => {
    if (!userId) return
    // Don't surface a loading state if we already have a cached answer —
    // the visible chip stays steady; only the background fetch runs.
    const hadCache = connectionCache.has(userId)
    if (!hadCache) setLoading(true)
    try {
      const data = await fetchConnection(userId)
      connectionCache.set(userId, data)
      setConnection(data)
    } finally {
      if (!hadCache) setLoading(false)
    }
  }, [userId])

  useEffect(() => {
    refresh()
  }, [refresh])

  // The OAuth grant happens in the external browser, so re-check the
  // connection whenever the user returns to the app window. Without this the
  // chip/notice stay stale (still showing "Connect" / "Finish Gmail setup")
  // until the page is remounted — the user had to tab out and back to refresh.
  useEffect(() => {
    if (!userId) return
    const recheck = () => { if (!document.hidden) refresh() }
    window.addEventListener('focus', recheck)
    document.addEventListener('visibilitychange', recheck)
    return () => {
      window.removeEventListener('focus', recheck)
      document.removeEventListener('visibilitychange', recheck)
    }
  }, [userId, refresh])

  usePolling({
    fn: async () => {
      if (!userId) return null
      return fetchConnection(userId)
    },
    // Stop when a connection appears that we didn't have before (initial
    // connect — show it even if send was skipped, so the needs-permission UI
    // can prompt) OR when a previously send-less connection becomes
    // send-capable (the send_only reconnect succeeded).
    shouldStop: (result) => result !== null && (connectionCanSend(result) || !connection),
    onComplete: (result) => {
      if (userId) connectionCache.set(userId, result)
      setConnection(result)
      setConnecting(false)
    },
    onTimeout: () => {
      setConnecting(false)
    },
    enabled: connecting,
  })

  const connect = useCallback(async () => {
    if (!userId || !currentOrg) return
    const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string
    if (!supabaseUrl) return
    const session = await getValidSession()
    if (!session?.access_token) return
    // If a connection exists but lacks send scope, reconnect requesting send
    // only (Google shows one approval screen, no extra checkboxes).
    const sendOnly = !!connection && !connectionCanSend(connection)
    const url = `${supabaseUrl}/functions/v1/email-oauth?action=auth&token=${session.access_token}&org_id=${currentOrg.id}`
      + (sendOnly ? '&send_only=1' : '')
    setConnecting(true)
    // [STANDALONE-WEB ADAPTATION] The desktop build opened the OAuth URL in the
    // system browser via Electron IPC (`open-external`). The web build opens it
    // in a new tab; the polling below (usePolling) detects the new connection
    // row once Google redirects back through the email-oauth callback.
    window.open(url, '_blank', 'noopener,noreferrer')
  }, [userId, currentOrg, connection])

  const disconnect = useCallback(async () => {
    if (!userId) return
    setDisconnecting(true)
    try {
      await revokeConnection()
      connectionCache.set(userId, null)
      setConnection(null)
    } catch (err) {
      console.error('Failed to disconnect Gmail:', err)
    } finally {
      setDisconnecting(false)
    }
  }, [userId])

  return {
    connection,
    loading: loading || disconnecting,
    connecting,
    connected: !!connection,
    // True only when a Gmail account is linked but hasn't granted send scope.
    needsSendPermission: !!connection && !connectionCanSend(connection),
    connect,
    disconnect,
    refresh,
  }
}

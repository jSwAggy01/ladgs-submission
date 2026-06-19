import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'

/** Seed Vault secrets pg_cron needs to POST to edge functions (idempotent). */
export async function ensureCronVaultSecrets(
  supabase: SupabaseClient,
  projectUrl: string,
  serviceRoleKey: string,
): Promise<void> {
  const url = projectUrl.replace(/\/$/, '')
  const key = serviceRoleKey.trim()
  if (!url || !key) return

  const { error } = await supabase.rpc('ensure_onekit_cron_vault_secrets', {
    p_url: url,
    p_service_role_key: key,
  })
  if (error) {
    console.warn('[ensureCronVault] could not seed vault secrets:', error.message)
  }
}

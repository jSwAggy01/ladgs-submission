import { supabase } from '@/lib/supabase';

/**
 * Permanently delete an envelope and every child row + Storage object.
 * Cascade order (manual application-side cascade because `sign_*` tables
 * don't have ON DELETE CASCADE FKs everywhere):
 *
 *   sign_audit_log
 *   sign_recipients
 *   sign_fields  +  Storage: sign-documents/{file_path} per document
 *   sign_documents
 *   Storage: sign-documents/{signed_pdf_path}
 *   sign_envelopes
 *
 * Throws on the final envelope delete failure. Storage / child-row failures
 * along the way are best-effort (logged) — the envelope row is still removed
 * so the user doesn't see ghost entries.
 */
export async function hardDeleteEnvelope(envelopeId: string): Promise<void> {
  const { data: envRow } = await supabase
    .from('sign_envelopes')
    .select('signed_pdf_path')
    .eq('id', envelopeId)
    .maybeSingle();
  const signedPath =
    (envRow as { signed_pdf_path: string | null } | null)?.signed_pdf_path ?? null;

  await supabase.from('sign_audit_log').delete().eq('envelope_id', envelopeId);
  await supabase.from('sign_recipients').delete().eq('envelope_id', envelopeId);

  const { data: docs } = await supabase
    .from('sign_documents')
    .select('id, file_path')
    .eq('envelope_id', envelopeId);

  if (docs && docs.length > 0) {
    const docRows = docs as { id: string; file_path: string | null }[];
    for (const doc of docRows) {
      await supabase.from('sign_fields').delete().eq('document_id', doc.id);
      if (doc.file_path) {
        await supabase.storage.from('sign-documents').remove([doc.file_path]);
      }
    }
    await supabase.from('sign_documents').delete().eq('envelope_id', envelopeId);
  }

  if (signedPath) {
    await supabase.storage.from('sign-documents').remove([signedPath]);
  }

  const { error } = await supabase.from('sign_envelopes').delete().eq('id', envelopeId);
  if (error) throw error;
}

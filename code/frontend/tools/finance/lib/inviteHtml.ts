// Shared transactional email body used for both the initial signing invite
// and the reminder follow-ups sent from EnvelopeDetail. Single source of
// truth so the visual style stays consistent across the two surfaces.

export function escapeInviteHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface BuildInviteHtmlOpts {
  recipientName: string;
  senderName: string;
  envelopeTitle: string;
  signingUrl: string;
  message?: string | null;
  // Optional sender-customizable intro paragraph. When set, replaces only
  // the canned "X has sent you Y for your signature" line in the email
  // body. The headline + ACTION REQUIRED badge stay system-controlled so
  // recipients can still recognize the email at a glance.
  bodyText?: string | null;
  // 'reminder' injects a friendly nudge line above the headline. The signing
  // link, token, and styling are otherwise identical to the original invite.
  mode?: 'invite' | 'reminder';
}

export function buildSigningInviteHtml(opts: BuildInviteHtmlOpts): string {
  const mode = opts.mode ?? 'invite';
  const recipientName = opts.recipientName ? escapeInviteHtml(opts.recipientName) : '';
  const senderName = escapeInviteHtml(opts.senderName || 'Someone');
  const title = escapeInviteHtml(opts.envelopeTitle);
  const messageBlock = opts.message
    ? `<div style="background:rgba(255,255,255,0.04);border-left:3px solid #e0772e;border-radius:4px;padding:12px 16px;margin:0 0 28px;font-size:14px;color:#cbd5e1;font-style:italic;">"${escapeInviteHtml(opts.message)}"</div>`
    : '';
  const reminderPrefix = mode === 'reminder'
    ? `<div style="background:rgba(91,127,168,0.12);border:1px solid rgba(91,127,168,0.24);border-radius:8px;padding:10px 14px;margin:0 0 20px;font-size:13px;color:#a8c0e0;font-weight:600;">Friendly reminder &mdash; your signature is still needed.</div>`
    : '';
  const headline = mode === 'reminder' ? 'Your signature is still needed' : 'You have a document to sign';
  const badge = mode === 'reminder' ? 'REMINDER' : 'ACTION REQUIRED';
  // Body paragraph: use the sender's custom intro when set, otherwise fall
  // back to the canned "X has sent you Y for your signature, Name." line.
  // `escapeInviteHtml` is applied so a sender can't inject markup; newlines
  // become <br/> so a multi-paragraph custom intro renders sensibly.
  const trimmedBody = (opts.bodyText ?? '').trim();
  const bodyParagraph = trimmedBody
    ? `<p style="font-size:15px;color:#cbd5e1;margin:0 0 24px;line-height:1.7;white-space:pre-wrap;">${escapeInviteHtml(trimmedBody).replace(/\n/g, '<br/>')}</p>`
    : `<p style="font-size:15px;color:#94a3b8;margin:0 0 24px;line-height:1.6;">
      <strong style="color:#f8fafc;">${senderName}</strong> has sent you <strong style="color:#f8fafc;">"${title}"</strong> for your signature${recipientName ? `, ${recipientName}` : ''}.
    </p>`;
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /></head>
<body style="font-family:Inter,Arial,sans-serif;background:#0a0b10;color:#e2e8f0;margin:0;padding:40px 20px;">
  <div style="max-width:560px;margin:0 auto;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);border-radius:16px;padding:40px 32px;">
    <div style="margin-bottom:24px;">
      <span style="display:inline-block;background:#e0772e;color:white;font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px;letter-spacing:0.05em;">${badge}</span>
    </div>
    ${reminderPrefix}
    <h1 style="font-size:22px;font-weight:700;margin:0 0 8px;color:#f8fafc;">${headline}</h1>
    ${bodyParagraph}
    ${messageBlock}
    <a href="${opts.signingUrl}" style="display:inline-block;background:#e0772e;color:white;text-decoration:none;font-weight:600;font-size:15px;padding:14px 28px;border-radius:10px;margin-bottom:28px;">Review &amp; Sign Document →</a>
    <p style="font-size:12px;color:#64748b;margin:0;line-height:1.6;">
      This link is unique to you. Do not share it. The link expires once the document is completed or voided.<br/>
      If you did not expect this, you can safely ignore this email.
    </p>
    <hr style="border:none;border-top:1px solid rgba(255,255,255,0.08);margin:28px 0 16px;" />
    <p style="font-size:11px;color:#475569;margin:0;">Powered by OneKit · E-Signatures</p>
  </div>
</body>
</html>`;
}

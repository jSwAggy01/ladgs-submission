// Plain-language copy shown when a Gmail account is linked but the send
// permission wasn't granted. Mirrors the Email tool's wording
// (tools/email/lib/gmail-send-permission-copy.ts) so the two tools read
// consistently; kept local to avoid cross-tool coupling.

export const GMAIL_SEND_PERMISSION_TITLE = 'One more step to send invites'

export function gmailSendPermissionBody(email: string): string {
  return (
    `You're signed in as ${email}, but OneKit still can't send email from that account. ` +
    `Tap Connect again — Google will ask you to approve sending (one screen, no extra checkboxes).`
  )
}

export const GMAIL_SEND_PERMISSION_ACTION = 'Connect again'

/** Short label for compact UI (sidebar chip). */
export const GMAIL_SEND_PERMISSION_SHORT = 'Finish Gmail setup'

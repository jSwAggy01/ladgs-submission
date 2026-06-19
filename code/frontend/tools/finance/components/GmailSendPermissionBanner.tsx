import { useAuth } from '@/context/AuthContext';
import { useGmailConnection } from '../hooks/useGmailConnection';
import { GmailSendPermissionNotice } from './GmailSendPermissionNotice';

// Self-contained "linked but can't send" banner for the E-Signatures main
// pages (Dashboard / Documents / Templates via FinanceShell). The sidebar chip
// alone is subtle, so — like the Email tool — surface the full notice up top.
// Renders nothing unless a Gmail account is linked without the send scope.
//
// The wrapper is transparent (no background/border) so the rounded amber card
// reads as a notice floating on the content page, not its own top bar.
export function GmailSendPermissionBanner() {
  const { user } = useAuth();
  const { connection, needsSendPermission, connect, connecting } = useGmailConnection(user?.id ?? null);

  if (!needsSendPermission || !connection) return null;

  return (
    <div className="px-7 pt-4 shrink-0">
      <GmailSendPermissionNotice
        email={connection.email_address}
        onConnect={connect}
        connecting={connecting}
      />
    </div>
  );
}

import { WarningCircle } from '@phosphor-icons/react';
import { GoogleGIcon } from '@/components/shared/BrandIcons';
import { B } from '@/theme/hybrid';
import {
  GMAIL_SEND_PERMISSION_TITLE,
  GMAIL_SEND_PERMISSION_ACTION,
  gmailSendPermissionBody,
} from '../lib/gmailSendPermissionCopy';

// Amber "linked but can't send" notice for the E-Signatures tool. Mirrors the
// Email tool's notice (a Gmail account is connected but the send permission
// wasn't granted) but uses this tool's card styling. Shown on EnvelopePrepare
// when `needsSendPermission` is true; "Connect again" triggers the send-only
// reconnect from useGmailConnection.
export function GmailSendPermissionNotice({
  email,
  onConnect,
  connecting,
}: {
  email: string;
  onConnect: () => void;
  connecting: boolean;
}) {
  return (
    <div
      className="flex items-start gap-3 rounded-[12px] px-4 py-3"
      style={{ background: 'rgba(217,119,6,0.06)', border: '1px solid rgba(217,119,6,0.22)' }}
    >
      <WarningCircle size={20} weight="fill" style={{ color: '#d97706', flexShrink: 0, marginTop: 1 }} />
      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-bold" style={{ color: '#b45309' }}>
          {GMAIL_SEND_PERMISSION_TITLE}
        </div>
        <div className="text-[12.5px] mt-0.5 leading-snug" style={{ color: B.textMid }}>
          {gmailSendPermissionBody(email)}
        </div>
        <button
          type="button"
          onClick={onConnect}
          disabled={connecting}
          className="mt-2.5 inline-flex items-center gap-2 rounded-[8px] px-3 h-8 cursor-pointer transition-colors disabled:opacity-60"
          style={{ background: '#fff', border: `1px solid ${B.sand}`, color: B.text }}
          onMouseEnter={(e) => { if (!connecting) e.currentTarget.style.background = B.warm; }}
          onMouseLeave={(e) => (e.currentTarget.style.background = '#fff')}
        >
          <GoogleGIcon className="w-4 h-4" />
          <span className="text-[12.5px] font-semibold">
            {connecting ? 'Opening Google…' : GMAIL_SEND_PERMISSION_ACTION}
          </span>
        </button>
      </div>
    </div>
  );
}

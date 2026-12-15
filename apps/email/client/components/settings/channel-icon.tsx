import { Discord } from '@/components/icons/icons';
import { MailIcon } from '@/components/icons/mail-icons';

export const providers = {
  telegram: { name: 'Telegram', hint: 'Send to a chat, group or topic.' },
  slack: { name: 'Slack', hint: 'Post to a channel in your workspace.' },
  discord: { name: 'Discord', hint: 'Post to a channel in your server.' },
  hubspot: { name: 'HubSpot', hint: 'Log mail on contacts and open support tickets.' },
  webhook: { name: 'Webhook', hint: 'Send a count to a public HTTPS endpoint.' },
};
export type Provider = keyof typeof providers;

export function ChannelIcon({ kind }: { kind: Provider | null }) {
  return (
    <span
      aria-hidden
      className="flex size-10 shrink-0 items-center justify-center rounded-[14px] bg-background/75"
    >
      {kind === 'telegram' ? (
        <svg viewBox="0 0 24 24" className="size-6">
          <circle cx="12" cy="12" r="12" fill="#27a5e5" />
          <path
            fill="white"
            d="M5 11.5 17.8 6.4c.7-.2 1.1.1.9.9L17 17c-.1.8-.6 1-1.3.6l-4.1-3c-.6-.4-.5-.8 0-1.3l4.2-4c.3-.3.1-.5-.3-.3l-6 3.9c-.5.3-1 .4-1.6.2l-2.8-.9c-.6-.2-.6-.5-.1-.7Z"
          />
        </svg>
      ) : kind === 'slack' ? (
        <svg viewBox="0 0 24 24" className="size-6">
          {['#36c5f0', '#2eb67d', '#ecb22e', '#e01e5a'].map((fill, i) => (
            <g key={fill} fill={fill} transform={`rotate(${90 * i} 12 12)`}>
              <rect x="1" y="6.5" width="10.4" height="4.9" rx="2.45" />
              <path d="M11.4 5.9H8.95a2.45 2.45 0 1 1 2.45-2.45Z" />
            </g>
          ))}
        </svg>
      ) : kind === 'hubspot' ? (
        <svg viewBox="0 0 24 24" className="size-6 text-[#ff7143]" fill="currentColor">
          <path d="M4 5 16 14V4m0 10-7 7" fill="none" stroke="currentColor" strokeWidth="2.2" />
          <circle cx="4" cy="5" r="3" />
          <circle cx="16" cy="3" r="2.4" />
          <circle cx="9" cy="21" r="2.2" />
          <circle cx="16" cy="14" r="4.6" fill="none" stroke="currentColor" strokeWidth="3" />
          <circle cx="16" cy="14" r="3.1" className="fill-background" />
        </svg>
      ) : kind === 'discord' ? (
        <Discord className="size-6 fill-[#6672f5]" />
      ) : (
        <MailIcon name={kind ? 'connect' : 'mail'} className="size-5 text-muted-foreground" />
      )}
    </span>
  );
}

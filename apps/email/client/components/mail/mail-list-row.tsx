import type { MouseEventHandler, ReactNode } from 'react';
import { cn, formatDate } from '@/lib/utils';

interface MailListRowProps {
  avatar: ReactNode;
  title: ReactNode;
  summary: ReactNode;
  date?: string | number;
  badges?: ReactNode;
  subtitle?: ReactNode;
  labels?: ReactNode;
  detail?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  unread?: boolean;
  muted?: boolean;
  selected?: boolean;
  focused?: boolean;
  threadId?: string;
  onClick?: MouseEventHandler<HTMLDivElement>;
}

export function MailListRow({
  avatar, title, summary, date, badges, subtitle, labels, detail, status, actions,
  unread, muted, selected, focused, threadId, onClick,
}: MailListRowProps) {
  return (
    <div className="select-none border-b md:my-1 md:border-none" onClick={onClick}>
      <div data-thread-id={threadId} className={cn(
        'hover:bg-offsetLight dark:hover:bg-primary/5 group relative mx-1 cursor-pointer rounded-lg py-2 text-left text-sm',
        selected && 'border-border bg-primary/5', focused && 'ring-primary/50',
      )}>
        {actions}
        <div className={cn('flex w-full items-center gap-4 px-4', muted && 'opacity-60')}>
          <div className="shrink-0">{avatar}</div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1">
                <span className={cn('truncate text-sm', unread ? 'font-bold' : 'font-medium')}>{title}</span>
                {badges}
              </div>
              {date != null && <span className="text-muted-foreground shrink-0 text-xs">{formatDate(date)}</span>}
            </div>
            {subtitle && <p className="text-foreground truncate text-sm">{subtitle}</p>}
            <div className="flex items-center justify-between gap-1">
              <p className="text-muted-foreground mt-1 truncate text-sm">{summary}</p>
              {labels}
            </div>
            {status && <div className="mt-1.5">{status}</div>}
            {detail && <div className={cn('mt-1.5 text-xs', status ? 'text-foreground/80' : 'text-muted-foreground line-clamp-2')}>
              {detail}
            </div>}
          </div>
        </div>
      </div>
    </div>
  );
}

import type { ReactNode, HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

interface SettingsCardProps extends HTMLAttributes<HTMLElement> {
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  action?: ReactNode;
  secondary?: boolean;
}

export function SettingsCard({
  title,
  description,
  children,
  footer,
  action,
  className,
  secondary,
  ...props
}: SettingsCardProps) {
  const Heading = secondary ? 'h2' : 'h1';
  return (
    <section className={cn('min-w-0 space-y-7 text-sm', className)} {...props}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-[1_1_220px] space-y-1.5">
          <Heading
            className={
              secondary ? 'text-base font-medium' : 'text-2xl font-semibold tracking-tight'
            }
          >
            {title}
          </Heading>
          {description && (
            <p className="max-w-xl text-[13px] leading-relaxed text-muted-foreground">
              {description}
            </p>
          )}
        </div>
        {action}
      </header>
      <div className="space-y-6">{children}</div>
      {footer && (
        <footer className="flex flex-wrap justify-end gap-2 border-t border-border/60 pt-5 [&_button]:rounded-xl">
          {footer}
        </footer>
      )}
    </section>
  );
}

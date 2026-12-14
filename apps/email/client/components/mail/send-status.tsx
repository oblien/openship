import { AlertTriangle, CircleAlert, Info, LoaderCircle } from 'lucide-react';

const statuses = {
  sending: { label: 'Sending…', icon: LoaderCircle, style: 'text-muted-foreground' },
  failed: { label: 'Send failed', icon: CircleAlert, style: 'bg-red-500/10 text-red-700 dark:text-red-400' },
  uncertain: { label: 'Delivery unconfirmed', icon: AlertTriangle, style: 'bg-amber-500/10 text-amber-800 dark:text-amber-300' },
  done: { label: 'Sent · copy unavailable', icon: Info, style: 'text-muted-foreground' },
};

export function SendStatus({ state }: { state: keyof typeof statuses }) {
  const { label, icon: Icon, style } = statuses[state];
  return <span className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-semibold ${style}`}>
    <Icon aria-hidden className={state === 'sending' ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} />
    {label}
  </span>;
}

import { Button } from '@/components/ui/button';
import type { useMailAssistantAvailability } from '@/hooks/use-mail-assistant';

type Availability = Pick<NonNullable<ReturnType<typeof useMailAssistantAvailability>>, 'placement' | 'permitted'>;

export function AssistantHostingNotice({ placement, permitted }: Availability) {
  if (placement === 'standard') {
    return (
      <div className="space-y-3">
        <p className="text-sm font-medium">Assistant is included with Dedicated Mail</p>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          Upgrade to run a private assistant for your mailbox.
        </p>
        <Button asChild size="sm" variant="outline">
          <a href="https://app.openship.io/billing/plans?product=email&mailProduct=dedicated" target="_blank" rel="noopener noreferrer">
            View dedicated plans
          </a>
        </Button>
      </div>
    );
  }
  return (
    <p role="status" className="text-[13px] leading-relaxed text-muted-foreground">
      {permitted
        ? 'Ask your mail administrator to enable the assistant runtime on your mail server.'
        : 'Open a mailbox hosted on this dedicated server to use Assistant.'}
    </p>
  );
}

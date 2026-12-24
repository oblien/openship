import { useState } from 'react';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@zero/server/trpc';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useTRPCClient } from '@/providers/query-provider';
import { ChannelIcon } from './channel-icon';

type Options = inferRouterInputs<AppRouter>['notifications']['beginHubSpot']['options'];
type Channels = inferRouterOutputs<AppRouter>['notifications']['list'];
type Review = NonNullable<Channels['pendingHubSpot']>;

export const defaultHubSpotOptions: Options = {
  createContacts: true,
  logIncoming: true,
  logReplies: false,
  tickets: false,
  includeSubject: false,
  includeBody: false,
  includeAttachments: false,
};

const actions = {
  createContacts: 'Create missing contacts',
  logIncoming: 'Log incoming emails',
  logReplies: 'Log replies from Sent',
  tickets: 'Open tickets for new threads',
};
const fields = {
  includeSubject: 'Subject',
  includeBody: 'Message text',
  includeAttachments: 'File attachments',
};

export function HubSpotChoices({ options, update }: { options: Options; update: (next: Options) => void }) {
  function group(items: Partial<Record<keyof Options, string>>) {
    return (
      <div className="space-y-1 rounded-2xl bg-foreground/[0.04] p-2">
        {(Object.keys(items) as (keyof Options)[]).map((key) => (
          <label
            key={key}
            className="flex cursor-pointer items-center justify-between gap-4 rounded-xl px-2 py-1.5 text-[13px] hover:bg-foreground/[0.04]"
          >
            {items[key]}
            <Switch
              aria-label={items[key]}
              checked={options[key]}
              disabled={key === 'tickets' && !options.logIncoming}
              onCheckedChange={(enabled) =>
                update({
                  ...options,
                  [key]: enabled,
                  ...(key === 'logIncoming' && !enabled && { tickets: false }),
                })
              }
            />
          </label>
        ))}
      </div>
    );
  }
  return (
    <>
      <div className="space-y-1.5">
        <h3 className="text-[13px] font-medium">Contact activity</h3>
        {group(actions)}
        {!options.logIncoming && !options.logReplies && (
          <p role="alert" className="text-xs text-destructive">
            Choose incoming emails, replies or both.
          </p>
        )}
      </div>
      <div className="space-y-1.5">
        <h3 className="text-[13px] font-medium">Include in HubSpot</h3>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          Always includes both email addresses, time and direction.
        </p>
        {group(fields)}
        {options.includeBody && (
          <p className="text-xs text-muted-foreground">
            Only the first 32,000 characters of plain text sync, including quoted replies.
          </p>
        )}
        {options.includeAttachments && (
          <p className="text-xs text-muted-foreground">
            Up to 10 private files per email, 2 MiB each and 5 MiB total. Inline images are skipped.
          </p>
        )}
        {(options.includeBody || options.includeAttachments) && (
          <p className="text-xs text-muted-foreground">
            For messages over 8 MiB including encoding, HubSpot receives neither text nor attachments.
          </p>
        )}
      </div>
    </>
  );
}

export function HubSpotSummary({ sync }: { sync: Pick<Review, 'account' | 'options' | 'stage'> }) {
  const { options } = sync;
  const selected = (items: Partial<Record<keyof Options, string>>) =>
    (Object.keys(items) as (keyof Options)[]).filter((key) => options[key]).map((key) => items[key]);
  return (
    <div className="space-y-1.5 rounded-2xl bg-foreground/[0.04] p-4 text-[13px] leading-relaxed">
      <p className="font-medium">HubSpot account {sync.account}</p>
      <p>{selected(actions).join(' · ')}</p>
      {!options.createContacts && <p>Existing contacts only.</p>}
      {sync.stage && <p>Tickets go to {sync.stage}.</p>}
      <p className="text-muted-foreground">
        {['Mailbox and contact addresses', 'Time', 'Direction', ...selected(fields)].join(' · ')}
      </p>
    </div>
  );
}

export function HubSpotConfirmation({
  draft,
  mailboxId,
  email,
  refresh,
}: {
  draft: Review;
  mailboxId: string;
  email: string;
  refresh: () => void;
}) {
  const client = useTRPCClient();
  const [busy, setBusy] = useState(false);
  const { preferences } = draft;
  async function finish(enable: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await client.notifications.finishHubSpot.mutate({ mailboxId, id: draft.id, enable });
      toast.success(enable ? 'HubSpot sync is on' : 'HubSpot setup cancelled');
    } catch {
      toast.error('Could not finish setup. Check your mailbox and try again.');
    } finally {
      refresh();
      setBusy(false);
    }
  }
  return (
    <section className="space-y-4 rounded-[20px] bg-foreground/[0.04] p-5">
      <div className="flex items-center gap-3">
        <ChannelIcon kind="hubspot" />
        <div className="min-w-0">
          <h2 className="font-medium">Review HubSpot sync</h2>
          <p className="break-words text-[13px] text-muted-foreground">
            {preferences.label} · {email}
          </p>
        </div>
      </div>
      <HubSpotSummary sync={draft} />
      <div className="space-y-1 break-words text-[13px] text-muted-foreground">
        {preferences.sender && <p>Only mail with {preferences.sender}</p>}
        {preferences.subject && <p>Only subjects containing “{preferences.subject}”</p>}
        <p>
          Only new messages sync, even after sign-out. Anyone with access to these records in HubSpot can see
          the shared data.
        </p>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button className="rounded-xl" variant="ghost" disabled={busy} onClick={() => void finish(false)}>
          Cancel
        </Button>
        <Button className="rounded-xl" disabled={busy} onClick={() => void finish(true)}>
          Enable sync
        </Button>
      </div>
    </section>
  );
}

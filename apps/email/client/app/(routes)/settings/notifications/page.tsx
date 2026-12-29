import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { HubSpotConfirmation } from '@/components/settings/hubspot-settings';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@zero/server/trpc';
import { toast } from 'sonner';
import { MailIcon } from '@/components/icons/mail-icons';
import { ChannelIcon, providers, type Provider } from '@/components/settings/channel-icon';
import { NotificationDialog } from '@/components/settings/notification-dialog';
import { SettingsCard } from '@/components/settings/settings-card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { useActiveConnection } from '@/hooks/use-connections';
import { useTRPC } from '@/providers/query-provider';

type Channels = inferRouterOutputs<AppRouter>['notifications']['list'];
type Channel = Channels['channels'][number];

const issues = {
  uncertain: 'Check HubSpot for a partial sync before resuming. Resuming starts with new mail.',
  connection: 'Inbox unavailable. Retrying automatically.',
  mailbox: 'Inbox changed. Sign in again to resume.',
  delivery: 'Delivery failed.',
  unavailable: 'Remove this channel and connect it again.',
};

export function channelDescription(item: Channel) {
  if (item.kind === 'hubspot' && item.issue === 'delivery' && !item.enabled) {
    return 'Sync paused after repeated failures. Check HubSpot for partial records. Resuming syncs only new mail and skips missed messages.';
  }
  if (item.issue) {
    return (
      issues[item.issue] +
      (item.issue === 'delivery'
        ? item.enabled
          ? ' Retrying automatically.'
          : ' Paused after repeated failures.'
        : '')
    );
  }
  if (!item.enabled || !item.preferences) return 'Paused';
  const { sender, subject } = item.preferences;
  return (
    [
      item.hubspot && 'HubSpot account ' + item.hubspot.account,
      sender && (item.hubspot ? 'With ' : 'From ') + sender,
      subject && `Subject contains “${subject}”`,
    ]
      .filter(Boolean)
      .join(' · ') || 'All new mail'
  );
}

function ChannelsList({ data, refresh }: { data: Channels; refresh: () => void }) {
  const trpc = useTRPC();
  const [params, setParams] = useSearchParams();
  const [dialog, setDialog] = useState<{ kind: Provider | null; channel?: Channel }>();
  const toggle = useMutation(
    trpc.notifications.manage.mutationOptions({
      onSuccess: refresh,
      onError: (error) => toast.error(error.message),
    }),
  );
  const full = data.channels.length >= data.maxChannels;
  const kinds = (Object.keys(providers) as Provider[]).filter((kind) => {
    if (kind === 'hubspot')
      return (
        data.hubspotAvailable &&
        !data.pendingHubSpot &&
        !data.channels.some((item) => item.kind === 'hubspot')
      );
    return kind !== 'webhook' || data.allowsWebhook;
  });
  return (
    <>
      {params.get('hubspot') === 'failed' && (
        <div
          role="alert"
          className="flex items-center gap-3 rounded-2xl bg-foreground/[0.04] p-4 text-[13px]"
        >
          HubSpot wasn’t connected. Check your account and permissions, then try again.
          <Button
            variant="ghost"
            size="sm"
            className="ms-auto rounded-xl"
            onClick={() => setParams({}, { replace: true })}
          >
            Dismiss
          </Button>
        </div>
      )}
      {data.pendingHubSpot && (
        <HubSpotConfirmation
          key={data.pendingHubSpot.id}
          draft={data.pendingHubSpot}
          mailboxId={data.mailboxId}
          email={data.email}
          refresh={refresh}
        />
      )}
      {data.channels.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-medium">Your channels</h2>
          <div className="space-y-2">
            {data.channels.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center gap-3 rounded-2xl bg-foreground/[0.04] p-4"
              >
                <ChannelIcon kind={item.kind} />
                <div
                  className="min-w-0 flex-[1_1_140px] space-y-1 data-[warning=true]:basis-52"
                  data-warning={item.kind === 'hubspot' && !item.enabled && !!item.issue}
                >
                  <p className="break-words font-medium">
                    {item.preferences?.label ?? 'Unavailable channel'}
                  </p>
                  <p id={`channel-status-${item.id}`} className="break-words text-[13px] text-muted-foreground">
                    {channelDescription(item)}
                  </p>
                </div>
                <div className="ms-auto flex items-center gap-3">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="rounded-xl text-[13px]"
                    aria-label={`Manage ${item.preferences?.label || 'unavailable channel'}`}
                    onClick={() => setDialog({ kind: item.kind, channel: item })}
                  >
                    Manage
                  </Button>
                  {item.kind && (
                    <Switch
                      aria-label={`Notifications for ${item.preferences.label}`}
                      aria-describedby={`channel-status-${item.id}`}
                      checked={item.enabled}
                      disabled={toggle.isPending}
                      onCheckedChange={(enabled) =>
                        toggle.mutate({
                          id: item.id,
                          mailboxId: data.mailboxId,
                          change: { action: enabled ? 'resume' : 'pause' },
                        })
                      }
                    />
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
      {full ? (
        <p className="text-[13px] text-muted-foreground">
          All {data.maxChannels} channels are in use. Remove one to add another.
        </p>
      ) : (
        <section className="space-y-3">
          <h2 className="font-medium">
            {data.channels.length ? 'Add another channel' : 'Connect a channel'}
          </h2>
          <div className="overflow-hidden rounded-[20px] bg-foreground/[0.04]">
            {kinds.map((kind) => (
              <button
                type="button"
                key={kind}
                aria-label={`Connect ${providers[kind].name}`}
                className="group flex w-full items-center gap-3.5 px-4 py-4 text-start transition-colors hover:bg-foreground/[0.04] focus-visible:outline-offset-[-3px] sm:px-5"
                onClick={() => setDialog({ kind })}
              >
                <ChannelIcon kind={kind} />
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block font-medium">{providers[kind].name}</span>
                  <span className="block text-[13px] text-muted-foreground">{providers[kind].hint}</span>
                </span>
                <span className="flex h-8 items-center gap-1.5 rounded-xl bg-foreground/[0.06] px-2 text-[13px] font-medium transition-colors group-hover:bg-foreground/10 sm:px-3">
                  <MailIcon name="plus" />
                  <span className="hidden sm:inline">Connect</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
      <div className="flex items-start gap-2 text-[13px] leading-relaxed text-muted-foreground">
        <MailIcon name="shield-check" className="mt-0.5" />
        <p>
          Alerts share only the number of matching messages.
          {(data.hubspotAvailable || data.channels.some((item) => item.kind === 'hubspot')) &&
            ' HubSpot sync shares the contact and message details you approve.'}
        </p>
      </div>
      {dialog && (
        <NotificationDialog
          {...dialog}
          mailboxId={data.mailboxId}
          close={() => setDialog(undefined)}
          refresh={refresh}
        />
      )}
    </>
  );
}

export default function NotificationsPage() {
  const trpc = useTRPC();
  const account = useActiveConnection();
  const query = useQuery(
    trpc.notifications.list.queryOptions(undefined, {
      refetchOnWindowFocus: true,
      refetchInterval: 60_000,
      gcTime: 0,
    }),
  );
  const changed = account.data?.email && query.data?.email && account.data.email !== query.data.email;
  return (
    <SettingsCard
      title="Notifications"
      description="Get alerts for new messages even when Webmail is closed."
    >
      {query.isError || changed ? (
        <div role="alert" className="space-y-2">
          <p>{changed ? 'Your mailbox changed. Reload to continue.' : 'Could not load your channels.'}</p>
          <Button
            variant="secondary"
            onClick={() => (changed ? window.location.reload() : void query.refetch())}
          >
            Reload
          </Button>
        </div>
      ) : query.data ? (
        <ChannelsList key={query.data.mailboxId} data={query.data} refresh={() => void query.refetch()} />
      ) : (
        <Skeleton className="h-48 w-full rounded-2xl" />
      )}
    </SettingsCard>
  );
}

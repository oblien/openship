import { useState, type FormEvent, type InputHTMLAttributes } from 'react';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@zero/server/trpc';
import { toast } from 'sonner';
import { MailIcon } from '@/components/icons/mail-icons';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useTRPCClient } from '@/providers/query-provider';
import { ChannelIcon, providers, type Provider } from './channel-icon';
import { defaultHubSpotOptions, HubSpotChoices, HubSpotSummary } from './hubspot-settings';

type Channel = inferRouterOutputs<AppRouter>['notifications']['list']['channels'][number];
type Destination = inferRouterInputs<AppRouter>['notifications']['connect']['destination'];
type Action = 'remove' | 'test' | 'save';

function Field({ label, ...props }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block min-w-0 flex-1 space-y-1.5">
      <span className="block text-[13px] font-medium">{label}</span>
      <input className="w-full" required autoComplete="off" spellCheck={false} {...props} />
    </label>
  );
}

function DestinationFields({ kind }: { kind: Destination['kind'] }) {
  if (kind === 'telegram')
    return (
      <>
        <Field
          name="token"
          label="Bot token"
          type="password"
          placeholder="Token from @BotFather"
          autoComplete="new-password"
          maxLength={150}
        />
        <div className="flex flex-wrap gap-3">
          <Field name="chat" label="Chat ID" placeholder="-100123456789" maxLength={64} />
          <Field
            name="topic"
            label="Topic ID (optional)"
            inputMode="numeric"
            pattern="[0-9]+"
            placeholder="General"
            required={false}
            maxLength={12}
          />
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Start a chat with the bot or add it to your group before testing.
        </p>
      </>
    );
  return (
    <>
      <Field
        name="url"
        label={kind === 'webhook' ? 'Public HTTPS URL' : 'Incoming webhook URL'}
        type="password"
        autoComplete="new-password"
        maxLength={kind === 'webhook' ? 2048 : 512}
        placeholder={
          kind === 'slack'
            ? 'https://hooks.slack.com/services/…'
            : kind === 'discord'
              ? 'https://discord.com/api/webhooks/…'
              : 'https://example.com/notifications'
        }
      />
      {kind === 'webhook' ? (
        <Field
          name="secret"
          label="Signing secret (optional)"
          type="password"
          minLength={16}
          maxLength={256}
          required={false}
          autoComplete="new-password"
          placeholder="At least 16 characters"
        />
      ) : (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {kind === 'slack'
            ? 'Enable Incoming Webhooks in your Slack app and choose a channel.'
            : 'In Discord, open the channel settings and choose Integrations → Webhooks.'}
        </p>
      )}
    </>
  );
}

function readDestination(kind: Destination['kind'], values: FormData): Destination {
  const field = (key: string) => String(values.get(key) || '').trim();
  if (kind === 'telegram')
    return {
      kind,
      botToken: field('token'),
      chatId: field('chat'),
      messageThreadId: field('topic') || undefined,
    };
  if (kind === 'webhook')
    return { kind, url: field('url'), hmacSecret: String(values.get('secret') || '') || undefined };
  return { kind, webhookUrl: field('url') };
}

interface Props {
  kind: Provider | null;
  channel?: Channel;
  mailboxId: string;
  close: () => void;
  refresh: () => void;
}

export function NotificationDialog({ kind, channel, mailboxId, close, refresh }: Props) {
  const client = useTRPCClient();
  const hubspot = kind === 'hubspot';
  const [options, setOptions] = useState(defaultHubSpotOptions);
  const [busy, setBusy] = useState<Action>();
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(!kind);
  const name = kind ? providers[kind].name : 'channel';
  const setupHubSpot = hubspot && !channel;
  const settings = channel?.preferences;
  const filtered = !!(settings?.sender || settings?.subject);

  const run = async (action: Action, event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (busy) return;
    setBusy(action);
    setError('');
    try {
      if (action === 'save' && event && kind) {
        // Keep credentials in the form only. Never enqueue a secret in the
        // durable mutation cache or put it into query keys or a URL.
        const form = new FormData(event.currentTarget);
        const preferences = {
          label: setupHubSpot ? name : String(form.get('label')).trim(),
          sender: String(form.get('sender') || '').trim() || undefined,
          subject: String(form.get('subject') || '').trim() || undefined,
        };
        if (channel) {
          await client.notifications.manage.mutate({
            mailboxId,
            id: channel.id,
            change: { action: 'edit', preferences },
          });
        } else if (kind === 'hubspot') {
          const { url } = await client.notifications.beginHubSpot.mutate({ mailboxId, preferences, options });
          window.location.assign(url);
          return;
        } else {
          await client.notifications.connect.mutate({
            mailboxId,
            preferences,
            destination: readDestination(kind, form),
          });
        }
        toast.success(channel ? 'Channel updated' : 'Test sent. Notifications are on.');
      } else if (channel && action !== 'save') {
        await client.notifications.manage.mutate({ mailboxId, id: channel.id, change: { action } });
        toast.success(action === 'test' ? 'Test sent' : 'Channel removed');
        if (action === 'test') return;
      }
      refresh();
      close();
    } catch (cause) {
      const code = (cause as { data?: { code?: string } })?.data?.code;
      setError(
        code === 'TOO_MANY_REQUESTS'
          ? 'Too many attempts. Try again in a minute.'
          : code === 'CONFLICT' || code === 'FORBIDDEN' || code === 'NOT_FOUND'
            ? 'Channel or mailbox changed. Reload your settings.'
            : 'Could not verify this channel. Check the details and permissions and try again.',
      );
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent
        showOverlay
        className="mail-settings max-h-[90dvh] w-[calc(100%-2rem)] max-w-[450px] overflow-y-auto rounded-3xl border-0 p-5 shadow-2xl sm:p-6"
      >
        <div className="mb-5 flex items-center gap-3">
          <ChannelIcon kind={kind} />
          <div className="min-w-0 space-y-1.5">
            <DialogTitle className="break-words text-base">
              {removing ? 'Remove channel?' : channel ? `Manage ${name}` : `Connect ${name}`}
            </DialogTitle>
            <DialogDescription className="break-words text-[13px]">
              {hubspot
                ? removing
                  ? 'Sync will stop. Existing records in HubSpot will remain.'
                  : channel
                    ? 'Reconnect to change which data you share.'
                    : 'Choose what to sync with your CRM.'
                : removing
                  ? `Alerts to ${settings?.label ?? 'this destination'} will stop immediately.`
                  : channel
                    ? channel.lastSentAt
                      ? `Last alert on ${new Date(channel.lastSentAt).toLocaleString()}`
                      : 'No new mail alerts sent yet.'
                    : 'We’ll send a test before turning on alerts.'}
            </DialogDescription>
          </div>
        </div>
        {error && (
          <p role="alert" className="mb-4 text-[13px] text-destructive">
            {error}
          </p>
        )}
        {removing ? (
          <div className="flex justify-end gap-2">
            <Button variant="ghost" disabled={!!busy} onClick={close}>
              Cancel
            </Button>
            <Button
              className="rounded-xl bg-red-600 text-white hover:bg-red-700"
              disabled={!!busy}
              onClick={() => void run('remove')}
            >
              Remove
            </Button>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={(event) => void run('save', event)}>
            {!setupHubSpot && (
              <Field
                label="Channel name"
                name="label"
                maxLength={64}
                defaultValue={settings?.label ?? name}
              />
            )}
            {channel?.hubspot && <HubSpotSummary sync={channel.hubspot} />}
            {!channel &&
              kind &&
              (kind === 'hubspot' ? (
                <HubSpotChoices options={options} update={setOptions} />
              ) : (
                <DestinationFields kind={kind} />
              ))}
            <details open={filtered || undefined} className="group text-[13px]">
              <summary className="flex cursor-pointer items-center gap-2 py-1 font-medium">
                <MailIcon name="mail" /> Message filters
                <MailIcon name="arrow-right" className="ms-auto size-3.5 group-open:rotate-90" />
              </summary>
              <div className="mt-3 space-y-3">
                <Field
                  name="sender"
                  label={hubspot ? 'Contact email' : 'From address'}
                  type="email"
                  required={false}
                  maxLength={254}
                  defaultValue={settings?.sender}
                  placeholder={hubspot ? 'Any contact' : 'Any sender'}
                />
                <Field
                  name="subject"
                  label="Subject contains"
                  required={false}
                  maxLength={120}
                  defaultValue={settings?.subject}
                  placeholder="Any subject"
                />
                <p className="text-xs text-muted-foreground">Messages must match every filter you set.</p>
              </div>
            </details>
            {!channel && (
              <p className="text-[13px] leading-relaxed text-muted-foreground">
                {hubspot
                  ? 'Review the account before enabling sync. Sync continues after sign-out.'
                  : 'Webmail checks your inbox after sign-out using encrypted credentials. Pause or remove the channel to stop.'}
              </p>
            )}
            <div
              className={`flex flex-wrap items-center justify-end gap-2 ${setupHubSpot ? 'sticky -bottom-5 -mx-5 bg-panelLight px-5 py-2 sm:-bottom-6 sm:-mx-6 sm:px-6 dark:bg-panelDark' : 'pt-1'}`}
            >
              {channel && (
                <>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="me-auto text-muted-foreground hover:text-red-500"
                    aria-label="Remove channel"
                    disabled={!!busy}
                    onClick={() => {
                      setRemoving(true);
                      setError('');
                    }}
                  >
                    <MailIcon name="trash" />
                  </Button>
                  {!hubspot && (
                    <Button
                      type="button"
                      variant="ghost"
                      className="rounded-xl"
                      disabled={!!busy}
                      onClick={() => void run('test')}
                    >
                      {busy === 'test' ? 'Testing…' : 'Send test'}
                    </Button>
                  )}
                </>
              )}
              <Button type="button" className="rounded-xl" variant="ghost" disabled={!!busy} onClick={close}>
                Cancel
              </Button>
              <Button
                type="submit"
                className="rounded-xl"
                disabled={!!busy || (setupHubSpot && !options.logIncoming && !options.logReplies)}
              >
                {channel
                  ? busy === 'save'
                    ? 'Saving…'
                    : 'Save'
                  : hubspot
                    ? busy
                      ? 'Connecting…'
                      : 'Continue to HubSpot'
                    : busy === 'save'
                      ? 'Testing…'
                      : 'Test & connect'}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

import { isRecord } from "@repo/contracts";
import { repos, type ChannelKind, type NotificationChannel, type NotificationDefault } from "@repo/db";
import { findCategory, type NotificationCategory } from "./notification-categories";

/** Apply the same defaults when dispatching an event and when rechecking a queued email. */
export function defaultNotificationChannels(
  definition: NotificationCategory | undefined,
  configured: NotificationDefault | undefined,
  fallback: ChannelKind[] = ["email"],
): ChannelKind[] {
  if (!(configured?.defaultEnabled ?? definition?.defaultEnabled)) return [];
  const kinds = configured?.defaultChannelKinds;
  return (definition?.defaultPerChannel
    ? kinds ?? definition.defaultChannelKinds ?? []
    : kinds?.length ? kinds : fallback) as ChannelKind[];
}

/** Recheck opt-outs for security notices and scheduled backup emails before sending. */
export async function notificationPreferenceAllows(
  userId: string,
  organizationId: string,
  category: string,
  channel: NotificationChannel,
  payload?: unknown,
): Promise<boolean> {
  const definition = findCategory(category);
  const scheduledBackup = category === "backup.failed" && channel.kind === "email" &&
    isRecord(payload) && typeof payload.backupAccessGroup === "string";
  if (!definition || (!definition.defaultPerChannel && !scheduledBackup)) return true;
  const choices = (await repos.notificationSubscription.listForUserInOrg(userId, organizationId))
    .filter((row) => row.category === category);
  const choice = choices.find((row) => row.channelId === channel.id);
  if (choice) return choice.enabled;
  // For backups a choice on any channel replaces the organization defaults.
  if (!definition.defaultPerChannel && choices.length) return false;
  const defaults = await repos.notificationDefault.listByOrganization(organizationId);
  const configured = defaults.find((row) => row.category === category);
  return defaultNotificationChannels(definition, configured).some(kind => kind === channel.kind);
}

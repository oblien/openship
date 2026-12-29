import { Analytics, type Result } from "./analytics";
import { CampaignLimits, CampaignProgress, pendingCount, QueueRate, SubmissionPace } from "./progress";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  CalendarDays,
  Users,
  ChartNoAxesColumn,
  Mail,
  CheckCircle2,
  Clock,
  PencilLine,
  Pause,
  Play,
  Send,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useTRPC } from "@/providers/query-provider";
import {
  field,
  refreshIn,
  format,
  muted,
  Notice,
  Status,
  useRefresh,
  when,
  type Campaign,
  type Overview,
  type Review,
} from "./shared";
import { Preview } from "./editor";
import { MailIcon } from "@/components/icons/mail-icons";
import { MailboxAvatar } from "@/components/ui/avatar";
import { parseAddressList } from "@/lib/email-utils";

function localDateTime(date: Date) {
  return new Date(+date - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

type Action = "send" | "resume" | "pause" | "cancel" | "discard";
const titles: Record<Action, string> = {
  send: "Review newsletter",
  resume: "Resume campaign?",
  pause: "Pause campaign?",
  discard: "Delete this draft?",
  cancel: "Cancel campaign?",
};

export function Details({
  data,
  id,
  review,
  edit,
  back,
}: {
  data: Overview;
  id: string;
  review?: Review;
  edit: (campaign: Campaign) => void;
  back: () => void;
}) {
  const trpc = useTRPC();
  const [result, setResult] = useState<Result>();
  const [showMessage, setShowMessage] = useState(false);
  const [offset, setOffset] = useState(0);
  const [action, setAction] = useState<Action | undefined>(review ? "send" : undefined);
  const [snapshot, setSnapshot] = useState(review);
  const [later, setLater] = useState(false);
  const [time, setTime] = useState("");
  const refresh = useRefresh();
  const query = useQuery(
    trpc.newsletters.campaign.queryOptions(
      { mailboxId: data.mailboxId, id, offset, result },
      {
        refetchOnWindowFocus: true,
        refetchInterval: (q) => {
          const c = q.state.data;
          if (c?.state === "scheduled") return refreshIn(c.scheduledAt);
          return c?.state === "sending" ? 8_000 : false;
        },
      },
    ),
  );
  const change = useMutation(trpc.newsletters.change.mutationOptions());
  if (query.error) return <Notice>{query.error.message}</Notice>;
  if (!query.data) return <p className={muted}>Loading campaign…</p>;
  const campaign = query.data;
  const { state, list, scheduledAt, finishedAt, unconfirmed } = campaign;
  const audience = data.lists.find((l) => l.id === campaign.listId);
  const active = state === "scheduled" || state === "sending";
  const draft = state === "draft";
  const left = pendingCount(campaign);
  const confirmSend = action === "send" || action === "resume";
  const changed =
    action === "send" &&
    (snapshot?.revision !== campaign.revision ||
      snapshot.audience.active !== audience?.active ||
      snapshot.audience.unsubscribed !== audience.unsubscribed);
  const recipients = action === "send" ? (snapshot?.audience.active ?? 0) : left;
  const scheduledFor = later && time ? new Date(time) : null;
  const validTime =
    !later ||
    (scheduledFor &&
      +scheduledFor > Date.now() + 1000 &&
      +scheduledFor < Date.now() + 366 * 86_400_000 &&
      localDateTime(scheduledFor) === time);
  function open(next?: Action) {
    if (next === "send" && audience) setSnapshot({ revision: campaign.revision, audience });
    setAction(next);
    const future = next === "resume" && scheduledAt && scheduledAt > Date.now() + 1000;
    setLater(!!future);
    setTime(future ? localDateTime(new Date(scheduledAt)) : "");
    change.reset();
  }
  async function confirm() {
    if (!action || changed || (confirmSend && !validTime)) return;
    try {
      await change.mutateAsync({
        mailboxId: data.mailboxId,
        id,
        revision: campaign.revision,
        action,
        expectedAudience:
          action === "send" && snapshot
            ? {
                active: snapshot.audience.active,
                unsubscribed: snapshot.audience.unsubscribed,
              }
            : undefined,
        scheduledAt: confirmSend && scheduledFor ? scheduledFor.toISOString() : undefined,
      });
      setAction(undefined);
      if (action === "discard") {
        back();
        await refresh({ discarded: id });
        return;
      }
      await refresh();
      if (confirmSend)
        toast.success(later ? "Newsletter scheduled" : "Newsletter queued. You can pause it here.");
    } catch {
      await refresh();
    }
  }
  const beforeSend = state === "scheduled" && left === campaign.total;
  const sender = campaign.from ? parseAddressList(campaign.from)[0] : data.sender;
  const date = finishedAt ?? scheduledAt ?? campaign.createdAt;
  const dateLabel = finishedAt ? "Finished" : scheduledAt ? "Send time" : "Created";
  return (
    <>
      <section className="mb-7">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <Status campaign={campaign} />
            <h2 className="mt-2 break-words text-[24px] font-medium leading-tight tracking-tight sm:text-[28px]">
              {campaign.subject}
            </h2>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 empty:hidden sm:pt-5">
            {draft && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Delete draft"
                  onClick={() => open("discard")}
                >
                  <Trash2 />
                </Button>
                <Button size="sm" variant="outline" onClick={() => edit(campaign)}>
                  <PencilLine />
                  Edit draft
                </Button>
                <Button
                  size="sm"
                  disabled={!audience?.active || !!data.issue}
                  onClick={() => open("send")}
                >
                  <Send />
                  Review send
                </Button>
              </>
            )}
            {(active || state === "paused") && (
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground"
                onClick={() => open("cancel")}
              >
                Cancel campaign
              </Button>
            )}
            {active && (
              <Button size="sm" variant="outline" onClick={() => open("pause")}>
                <Pause /> Pause
              </Button>
            )}
            {state === "paused" && (
              <Button size="sm" disabled={!!data.issue} onClick={() => open("resume")}>
                <Play /> Resume
              </Button>
            )}
          </div>
        </div>
        <div className="mt-6 grid gap-x-6 gap-y-4 rounded-2xl bg-foreground/[0.035] p-4 text-[13px] sm:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_auto] sm:p-5">
          <div className="flex min-w-0 items-center gap-3">
            <MailboxAvatar account={sender ?? data.sender} className="size-9 shrink-0 rounded-xl" />
            <div className="min-w-0">
              <p className="truncate font-medium">{sender?.name || "From"}</p>
              <p className="mt-0.5 truncate text-muted-foreground" title={data.sender.email}>
                {data.sender.email}
              </p>
            </div>
          </div>
          <div className="min-w-0">
            <p className="truncate font-medium" title={list}>
              {list}
            </p>
            <p className="mt-0.5 text-muted-foreground">
              {format(draft ? (audience?.active ?? 0) : campaign.total)}{" "}
              {draft ? "active subscribers" : "recipients"}
            </p>
          </div>
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 font-medium">
              <MailIcon name="scheduled" className="text-muted-foreground" />
              {dateLabel}
            </p>
            <time
              dateTime={new Date(date).toISOString()}
              className="mt-0.5 block text-muted-foreground"
            >
              {when(date)}
            </time>
          </div>
        </div>
        {!draft && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-x-5 gap-y-2 text-[13px]">
            <CampaignProgress campaign={campaign} detail />
            {(campaign.queued || state === "sending") && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                <span className="tabular-nums text-foreground">{format(left)} remaining</span>
                {campaign.queue.retryAt ? (
                  <QueueRate queue={campaign.queue} />
                ) : (
                  <SubmissionPace sample={campaign} remaining={left} />
                )}
              </div>
            )}
          </div>
        )}
        {campaign.issue && <Notice>{campaign.issue}</Notice>}
        {(draft || state === "paused") && data.issue && <Notice>{data.issue}</Notice>}
        {unconfirmed > 0 && (
          <Notice>
            {format(unconfirmed)} submissions could not be confirmed. Check the provider log before
            resending.
          </Notice>
        )}
      </section>
      {!draft && (
        <nav
          aria-label="Campaign views"
          className="mb-5 flex items-center gap-6 border-b border-border/60 text-sm"
        >
          {[false, true].map((preview) => {
            const Icon = preview ? Mail : beforeSend ? Users : ChartNoAxesColumn;
            return (
              <button
                key={String(preview)}
                aria-pressed={showMessage === preview}
                onClick={() => setShowMessage(preview)}
                className="-mb-px flex items-center gap-2 border-b-2 border-transparent pb-3 font-medium text-muted-foreground hover:text-foreground aria-pressed:border-foreground aria-pressed:text-foreground"
              >
                <Icon className="size-4" />
                {preview ? "Message" : beforeSend ? "Recipients" : "Analytics"}
              </button>
            );
          })}
        </nav>
      )}
      {draft || showMessage ? (
        <div className="mx-auto max-w-2xl">
          <Preview content={campaign} list={list} />
        </div>
      ) : (
        <Analytics
          campaign={campaign}
          beforeSend={beforeSend}
          offset={offset}
          setOffset={setOffset}
          result={result}
          filter={(v) => {
            setResult(v);
            setOffset(0);
          }}
        />
      )}
      <Dialog open={!!action} onOpenChange={(v) => !v && !change.isPending && open()}>
        {action && (
          <DialogContent
            showOverlay
            className="grid max-h-[90dvh] w-[calc(100%-2rem)] gap-4 overflow-y-auto rounded-2xl"
          >
            <DialogTitle>{titles[action]}</DialogTitle>
            <DialogDescription className="leading-5">
              {confirmSend
                ? "Send a separate email to each subscribed address in " + list + "."
                : action === "discard"
                  ? "This permanently deletes the draft."
                  : "This stops future submissions. Messages already handed off cannot be recalled."}
            </DialogDescription>
            {confirmSend && (
              <>
                <div className="space-y-2 rounded-xl bg-foreground/[0.04] p-4 text-[13px]">
                  <p className="break-words font-medium">{campaign.subject}</p>
                  <p className="break-words text-muted-foreground">
                    {data.sender.email} →{" "}
                    <span className="whitespace-nowrap">
                      {format(recipients)} {action === "resume" ? "pending" : "subscribed"}
                    </span>
                  </p>
                  <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <CheckCircle2 className="size-4 shrink-0" />
                    One-click unsubscribe included
                  </p>
                </div>
                <CampaignLimits perMinute={data.queue.perMinute} />
                <div className="flex gap-1 rounded-xl bg-foreground/[0.04] p-1">
                  {[false, true].map((value) => {
                    const Icon = value ? CalendarDays : Clock;
                    return (
                      <button
                        key={String(value)}
                        aria-pressed={later === value}
                        onClick={() => setLater(value)}
                        className="flex flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-[13px] text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
                      >
                        <Icon className="size-4" />
                        {value ? "Schedule" : "Send now"}
                      </button>
                    );
                  })}
                </div>
                {later && (
                  <div className="space-y-2.5">
                    <label className={muted}>
                      Local time · {Intl.DateTimeFormat().resolvedOptions().timeZone}
                      <input
                        aria-label="Send date and time"
                        type="datetime-local"
                        value={time}
                        min={localDateTime(new Date())}
                        onChange={(e) => setTime(e.target.value)}
                        className={field + " mt-1.5 dark:[color-scheme:dark]"}
                      />
                    </label>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => setTime(localDateTime(new Date(Date.now() + 3_600_000)))}
                      >
                        In an hour
                      </Button>
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => {
                          const d = new Date();
                          d.setDate(d.getDate() + 1);
                          d.setHours(9, 0, 0, 0);
                          setTime(localDateTime(d));
                        }}
                      >
                        Tomorrow at 9 AM
                      </Button>
                    </div>
                    {time && !validTime && (
                      <Notice>Choose a valid future time within the next year.</Notice>
                    )}
                  </div>
                )}
                <p className={muted}>
                  Only send to people who opted in. Anyone who unsubscribes before their turn
                  will be skipped.
                </p>
                {changed && (
                  <Notice>The draft or group changed. Go back and review it again.</Notice>
                )}
                {data.issue && <Notice>{data.issue}</Notice>}
              </>
            )}
            {change.error && <Notice>{change.error.message}</Notice>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" disabled={change.isPending} onClick={() => open()}>
                {confirmSend ? "Back" : "Keep"}
              </Button>
              <Button
                disabled={
                  change.isPending ||
                  changed ||
                  (confirmSend && (!validTime || !!data.issue || !recipients))
                }
                onClick={() => void confirm()}
              >
                {confirmSend
                  ? later
                    ? "Schedule newsletter"
                    : action === "resume"
                      ? "Resume campaign"
                      : "Send newsletter"
                  : titles[action].replace("?", "")}
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

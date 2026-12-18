import { Analytics, pendingCount, type Result } from "./analytics";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  CalendarDays,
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
  type Overview,
  type Review,
} from "./shared";
import { Preview } from "./editor";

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
  edit: () => void;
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
  return (
    <>
      <div className={draft ? "grid min-w-0 gap-7 lg:grid-cols-2 lg:gap-10" : "mb-5"}>
        <section className="min-w-0 py-1">
          <Status state={state} />
          <h2 className="mt-4 break-words text-2xl font-semibold tracking-tight">
            {campaign.subject}
          </h2>
          <dl
            className={
              draft
                ? "mt-5 space-y-3 text-[13px]"
                : "mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[13px]"
            }
          >
            {[
              ["From", campaign.from ?? data.sender.email],
              ["Group", list],
              [
                finishedAt ? "Finished" : scheduledAt ? "Scheduled" : "Created",
                when(finishedAt ?? scheduledAt ?? campaign.createdAt),
              ],
            ].map(([label, value]) => (
              <div key={label} className="flex gap-2">
                <dt className={(draft ? "w-24 " : "") + "shrink-0 text-muted-foreground"}>
                  {label}
                </dt>
                <dd className="break-all">{value}</dd>
              </div>
            ))}
          </dl>
          {campaign.issue && <Notice>{campaign.issue}</Notice>}
          {(draft || state === "paused") && data.issue && <Notice>{data.issue}</Notice>}
          {draft ? (
            <p className={muted + " my-6"}>
              {format(audience?.active ?? 0)} active subscribers. Each person gets a separate copy
              and a private unsubscribe link.
            </p>
          ) : (
            unconfirmed > 0 && (
              <Notice>
                {format(unconfirmed)} submissions could not be confirmed. Check the provider log
                before resending.
              </Notice>
            )
          )}
          <div className="mt-5 flex flex-wrap gap-2">
            {draft && (
              <>
                <Button disabled={!audience?.active || !!data.issue} onClick={() => open("send")}>
                  <Send />
                  Review send
                </Button>
                <Button variant="secondary" onClick={edit}>
                  <PencilLine />
                  Edit draft
                </Button>
                <Button variant="ghost" aria-label="Delete draft" onClick={() => open("discard")}>
                  <Trash2 />
                </Button>
              </>
            )}
            {active && (
              <Button onClick={() => open("pause")}>
                <Pause />
                Pause
              </Button>
            )}
            {state === "paused" && (
              <Button disabled={!!data.issue} onClick={() => open("resume")}>
                <Play />
                Resume
              </Button>
            )}
            {(active || state === "paused") && (
              <Button variant="ghost" onClick={() => open("cancel")}>
                Cancel campaign
              </Button>
            )}
          </div>
        </section>
        {draft && <Preview content={campaign} list={list} />}
      </div>
      {!draft && (
        <>
          <div className="mb-5 flex items-center gap-6 border-b border-border/60 text-sm">
            {[false, true].map((preview) => {
              const Icon = preview ? Mail : ChartNoAxesColumn;
              return (
                <button
                  key={String(preview)}
                  aria-pressed={showMessage === preview}
                  onClick={() => setShowMessage(preview)}
                  className="-mb-px flex items-center gap-2 border-b-2 border-transparent pb-3 font-medium text-muted-foreground hover:text-foreground aria-pressed:border-foreground aria-pressed:text-foreground"
                >
                  <Icon className="size-4" />
                  {preview ? "Message" : "Analytics"}
                </button>
              );
            })}
          </div>
          {showMessage ? (
            <div className="mx-auto max-w-2xl">
              <Preview content={campaign} list={list} />
            </div>
          ) : (
            <Analytics
              campaign={campaign}
              offset={offset}
              setOffset={setOffset}
              result={result}
              filter={(v) => {
                setResult(v);
                setOffset(0);
              }}
            />
          )}
        </>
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
                    <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />
                    Marketing · One-click unsubscribe included
                  </p>
                </div>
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
                  Marketing approval is required. People who opt out before their turn will be
                  skipped.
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

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  CalendarDays,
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
  format,
  muted,
  Notice,
  Paging,
  Status,
  useRefresh,
  when,
  type Overview,
  type Review,
} from "./shared";
import { Preview } from "./editor";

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
  const [offset, setOffset] = useState(0);
  const [action, setAction] = useState<Action | undefined>(review ? "send" : undefined);
  const [snapshot, setSnapshot] = useState(review);
  const [later, setLater] = useState(false);
  const [time, setTime] = useState("");
  const refresh = useRefresh();
  const query = useQuery(
    trpc.newsletters.campaign.queryOptions(
      { id, offset },
      {
        refetchInterval: (q) =>
          ["scheduled", "sending"].includes(q.state.data?.state ?? "") ? 8000 : false,
      },
    ),
  );
  const change = useMutation(trpc.newsletters.change.mutationOptions());
  if (query.error) return <Notice>{query.error.message}</Notice>;
  if (!query.data) return <p className={muted}>Loading campaign…</p>;
  const campaign = query.data;
  const { state, list, scheduledAt, finishedAt, total, submitted, rejected, skipped, unconfirmed } =
    campaign;
  const audience = data.lists.find((l) => l.id === campaign.listId);
  const active = state === "scheduled" || state === "sending";
  const draft = state === "draft";
  const left = total - submitted - rejected - skipped - unconfirmed;
  const confirmSend = action === "send" || action === "resume";
  const changed =
    action === "send" &&
    (snapshot?.revision !== campaign.revision ||
      snapshot.audience.active !== audience?.active ||
      snapshot.audience.unsubscribed !== audience.unsubscribed);
  const recipients = action === "send" ? (snapshot?.audience.active ?? 0) : left;
  const scheduledFor = later && time ? new Date(time) : null;
  const validTime = !later || (scheduledFor && +scheduledFor > Date.now() + 1000);
  function open(next?: Action) {
    if (next === "send" && audience) setSnapshot({ revision: campaign.revision, audience });
    setAction(next);
    setLater(false);
    setTime("");
    change.reset();
  }
  async function confirm() {
    if (!action || changed) return;
    try {
      await change.mutateAsync({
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
      <div className="grid min-w-0 gap-7 lg:grid-cols-2 lg:gap-10">
        <section className="min-w-0 py-1">
          <Status state={state} />
          <h2 className="mt-4 break-words text-2xl font-semibold tracking-tight">
            {campaign.subject}
          </h2>
          <dl className="mt-5 space-y-3 text-[13px]">
            {[
              ["From", campaign.from ?? data.sender.email],
              ["Mailing list", list],
              [
                finishedAt ? "Finished" : scheduledAt ? "Scheduled" : "Created",
                when(finishedAt ?? scheduledAt ?? campaign.createdAt),
              ],
            ].map(([label, value]) => (
              <div key={label} className="flex gap-3">
                <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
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
            <div className="my-7">
              <div className="mb-2 flex items-center justify-between text-[13px]">
                <strong className="font-medium">
                  {format(submitted)} of {format(total)} submitted
                </strong>
                <span className="text-muted-foreground">
                  {format(skipped)} skipped · {format(rejected)} rejected
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-foreground/10">
                <div
                  className="h-full rounded-full bg-emerald-500"
                  style={{ width: (total ? (submitted / total) * 100 : 0) + "%" }}
                />
              </div>
              {unconfirmed > 0 && (
                <Notice>
                  {format(unconfirmed)} submissions could not be confirmed. Check the provider log
                  before resending.
                </Notice>
              )}
              <p className={muted + " mt-3"}>
                Submitted means the mail provider accepted the message for processing. Inbox
                delivery can happen later.
              </p>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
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
        <Preview content={campaign} list={list} />
      </div>
      {!draft && (
        <section className="mt-9">
          <h3 className="mb-3 text-sm font-medium">Recipients · {format(total)}</h3>
          {campaign.recipients.map((r) => (
            <div
              key={r.email}
              className="flex flex-wrap items-center gap-3 border-t border-border/60 py-3 text-[13px]"
            >
              <span className="min-w-0 flex-1 truncate" title={r.email}>
                {r.email}
              </span>
              <span
                className="hidden max-w-[28%] truncate text-xs text-muted-foreground sm:block"
                title={r.receipt ?? ""}
              >
                {r.receipt}
              </span>
              <span className="text-muted-foreground">{r.leftAt && "Unsubscribed"}</span>
              <span className="capitalize">
                {r.state === "pending" && state === "cancelled" ? "Cancelled" : r.state}
              </span>
            </div>
          ))}
          <Paging more={campaign.more} offset={offset} onChange={setOffset} />
        </section>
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
                  <label className={muted}>
                    Local time · {Intl.DateTimeFormat().resolvedOptions().timeZone}
                    <input
                      aria-label="Send date and time"
                      type="datetime-local"
                      value={time}
                      onChange={(e) => setTime(e.target.value)}
                      className={field + " mt-1.5"}
                    />
                  </label>
                )}
                <p className={muted}>
                  Marketing approval is required. People who opt out before their turn will be
                  skipped.
                </p>
                {changed && (
                  <Notice>The draft or mailing list changed. Go back and review it again.</Notice>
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

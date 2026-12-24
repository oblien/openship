import { Fragment, useEffect, useRef } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@zero/server/trpc";
import { format } from "date-fns";
import { toast } from "sonner";
import { useTRPC } from "@/providers/query-provider";
import { renderSanitizedMailHtml, type PreviewAttachment } from "@/lib/mail-html";
import { MailListRow } from "./mail-list-row";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ArrowLeft, ThreeDots, Trash, X } from "@/components/icons/icons";
import { SendStatus } from "./send-status";
import { AssistantIcon, MailIcon } from "@/components/icons/mail-icons";

type ScheduledItem = inferRouterOutputs<AppRouter>["outbox"]["list"]["items"][number];

const stateLabels = {
  approval: "Needs approval",
  pending: "Scheduled",
  running: "Processing",
  done: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
  uncertain: "Delivery unconfirmed",
};

export function useScheduledActions(onChange: () => void) {
  const trpc = useTRPC();
  const callbacks = {
    onSuccess: onChange,
    onError: (e: { message: string }) => toast.error(e.message),
  };
  const cancel = useMutation(trpc.outbox.cancel.mutationOptions(callbacks));
  const remove = useMutation(trpc.outbox.remove.mutationOptions(callbacks));
  const reschedule = useMutation(trpc.outbox.reschedule.mutationOptions(callbacks));
  return {
    busy: cancel.isPending || remove.isPending || reschedule.isPending,
    cancel: (id: string) => cancel.mutate({ id }),
    remove: (id: string) => remove.mutate({ id }),
    reschedule: ({ id, revision }: ScheduledItem, at?: string) =>
      reschedule.mutate({ id, revision, at }),
  };
}

interface ScheduledProps {
  item: ScheduledItem;
  actions: ReturnType<typeof useScheduledActions>;
  onEdit: () => void;
}

function canReschedule(item: ScheduledItem) {
  return item.kind === "send" && item.state === "pending" && !item.grantId;
}

function ScheduledMenu({ item, actions, onEdit }: ScheduledProps) {
  const canCancel = item.kind === "send" && ["pending", "approval"].includes(item.state);
  const canRemove = ["done", "cancelled", "failed", "uncertain"].includes(item.state);
  if (!canCancel && !canRemove) return null;
  const subject = item.subject || "(No subject)";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="text-iconLight dark:text-iconDark relative size-8 shrink-0"
          aria-label={`Actions for ${subject}`}
          disabled={actions.busy}
        >
          <ThreeDots className="fill-current" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44 rounded-xl p-1.5">
        {canReschedule(item) && (
          <>
            <DropdownMenuItem onSelect={() => actions.reschedule(item)}>
              <MailIcon name="send" />
              Send now
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onEdit}>
              <MailIcon name="scheduled" />
              Change time
            </DropdownMenuItem>
          </>
        )}
        {canCancel && (
          <DropdownMenuItem onSelect={() => actions.cancel(item.id)}>
            <X className="fill-current" />
            {item.state === "approval" ? "Decline proposal" : "Cancel send"}
          </DropdownMenuItem>
        )}
        {canRemove && (
          <DropdownMenuItem onSelect={() => actions.remove(item.id)}>
            <Trash className="fill-current" />
            Remove
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ScheduleTime({ item }: { item: ScheduledItem }) {
  const archived = item.state === "done" || item.state === "cancelled";
  const date = new Date(archived ? item.updatedAt : item.dueAt);
  const status = item.state === "done" && item.kind === "send" ? "Sent" : stateLabels[item.state];
  if (item.state === "approval") return <span className="text-foreground">{status}</span>;
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {item.kind === "send" && (item.state === "failed" || item.state === "uncertain") ? (
        <SendStatus state={item.state} />
      ) : item.state === "pending" ? (
        <MailIcon name="clock" className="size-3.5" />
      ) : (
        <span>{status}</span>
      )}
      <time dateTime={date.toISOString()} title={date.toLocaleString()}>
        {format(date, "MMM d, h:mm a")}
      </time>
    </span>
  );
}

export function ScheduledMessage({
  selected,
  onSelect,
  ...props
}: ScheduledProps & { selected: boolean; onSelect: () => void }) {
  const { item } = props;
  const subject = item.subject || "(No subject)";
  return (
    <MailListRow
      selected={selected}
      title={subject}
      summary={item.to.join(", ") || "Returns to your inbox"}
      avatar={
        <span className="text-iconLight dark:text-iconDark flex size-9 items-center justify-center rounded-full bg-primary/5">
          {item.grantId ? (
            <AssistantIcon className="size-5" />
          ) : (
            <MailIcon name={item.state === "done" ? "mail" : "scheduled"} className="size-4" />
          )}
        </span>
      }
      actions={
        <button
          type="button"
          aria-label={`Review ${subject}`}
          aria-pressed={selected}
          className="absolute inset-0 cursor-pointer rounded-lg focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={onSelect}
        />
      }
      labels={<ScheduledMenu {...props} />}
      status={
        <div className="text-muted-foreground text-xs">
          <ScheduleTime item={item} />
        </div>
      }
      detail={item.error && <span role="alert">{item.error}</span>}
    />
  );
}

interface ReaderProps extends ScheduledProps {
  editing: boolean;
  onCancelEdit: () => void;
  onClose: () => void;
  onChange: () => void;
}

export function ScheduledReader({
  editing,
  onCancelEdit,
  onClose,
  onChange,
  ...props
}: ReaderProps) {
  const { item, actions } = props;
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  return (
    <article
      className="flex h-full min-w-0 flex-col"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (editing) onCancelEdit();
        else onClose();
      }}
    >
      <header className="flex shrink-0 items-center gap-3 border-b border-border/40 p-3">
        <Button
          ref={back}
          variant="ghost"
          size="icon"
          onClick={onClose}
          aria-label="Back to scheduled mail"
        >
          <ArrowLeft className="fill-current" />
        </Button>
        <div className="text-muted-foreground flex-1 text-sm">
          <ScheduleTime item={item} />
        </div>
        <ScheduledMenu {...props} />
      </header>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 sm:p-6">
        <h2 className="break-words text-xl font-medium">{item.subject || "(No subject)"}</h2>
        {item.error && (
          <p role="alert" className="text-sm">
            {item.error}
          </p>
        )}
        {editing && canReschedule(item) && (
          <form
            className="flex flex-wrap items-end gap-2 rounded-xl bg-primary/5 p-4"
            onSubmit={(event) => {
              event.preventDefault();
              const date = new Date(String(new FormData(event.currentTarget).get("at")));
              if (Number.isFinite(date.getTime())) actions.reschedule(item, date.toISOString());
            }}
          >
            <label className="space-y-1.5 text-xs">
              <span className="text-muted-foreground block">
                Send time · {Intl.DateTimeFormat().resolvedOptions().timeZone}
              </span>
              <Input
                type="datetime-local"
                required
                name="at"
                defaultValue={format(
                  new Date(Math.max(item.dueAt, Date.now() + 60_000)),
                  "yyyy-MM-dd'T'HH:mm",
                )}
              />
            </label>
            <Button size="sm" disabled={actions.busy}>
              Save time
            </Button>
            <Button size="sm" type="button" variant="ghost" onClick={onCancelEdit}>
              Cancel
            </Button>
          </form>
        )}
        <ReviewMessage id={item.id} revision={item.revision} onChange={onChange} />
      </div>
    </article>
  );
}

function MessagePreview({
  html,
  attachments,
}: {
  html: string;
  attachments?: PreviewAttachment[];
}) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!host.current) return;
    renderSanitizedMailHtml(
      host.current.shadowRoot ?? host.current.attachShadow({ mode: "open" }),
      html,
      "light",
      attachments,
    );
  }, [html, attachments]);
  return <div ref={host} className="overflow-auto rounded-lg bg-white p-4" />;
}

function ReviewMessage({
  id,
  revision,
  onChange,
}: {
  id: string;
  revision: number;
  onChange: () => void;
}) {
  const trpc = useTRPC();
  const details = useQuery(trpc.outbox.get.queryOptions({ id }));
  const { refetch } = details;
  const previousRevision = useRef(revision);
  useEffect(() => {
    if (previousRevision.current !== revision) {
      previousRevision.current = revision;
      void refetch();
    }
  }, [revision, refetch]);
  const approve = useMutation(
    trpc.outbox.approve.mutationOptions({
      onSuccess: () => {
        toast.success("Approved. You can still cancel before sending starts.");
        onChange();
      },
      onError: (e) => toast.error(e.message),
    }),
  );
  if (details.isPending)
    return (
      <p role="status" className="text-muted-foreground text-[13px]">
        Loading message…
      </p>
    );
  if (details.isError)
    return (
      <p role="alert" className="text-muted-foreground text-[13px]">
        {details.error.message}
      </p>
    );
  const item = details.data;
  if (!("message" in item.payload))
    return (
      <p className="text-muted-foreground text-[13px]">
        {item.payload.ids.length} snoozed messages
      </p>
    );
  const { from, message } = item.payload;
  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 break-words border-b border-border/40 pb-5 text-sm">
        <dt className="text-muted-foreground">From</dt>
        <dd>{from}</dd>
        {(
          [
            ["To", message.to],
            ["Cc", message.cc],
            ["Bcc", message.bcc],
          ] as const
        ).map(([label, values]) =>
          values?.length ? (
            <Fragment key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd>{values.join(", ")}</dd>
            </Fragment>
          ) : null,
        )}
      </dl>
      {item.previewHtml ? (
        <MessagePreview html={item.previewHtml} attachments={message.attachments} />
      ) : (
        <div className="whitespace-pre-wrap break-words text-sm leading-relaxed">
          {message.text || "(Empty message)"}
        </div>
      )}
      {!!message.attachments?.length && (
        <ul className="text-muted-foreground text-xs">
          {message.attachments.map((file, index) => (
            <li key={index}>
              {file.name} · {file.type}
            </li>
          ))}
        </ul>
      )}
      {item.state === "approval" && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/40 pt-3">
          <p className="text-muted-foreground text-xs">
            {item.dueAt > Date.now()
              ? `Sends ${format(new Date(item.dueAt), "MMM d, h:mm a")}`
              : "Sends after approval, with 15 seconds to undo."}
          </p>
          <Button
            size="sm"
            disabled={approve.isPending}
            onClick={() => approve.mutate({ id, revision: item.revision })}
          >
            <MailIcon name="send" />
            {approve.isPending ? "Approving…" : "Approve send"}
          </Button>
        </div>
      )}
    </div>
  );
}

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowRight, Ellipsis, FolderPlus, Plus, Search, UserPlus, Users, X } from "lucide-react";
import { toast } from "sonner";
import { useTRPC } from "@/providers/query-provider";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  dateText,
  field,
  format,
  GroupDot,
  ListPicker,
  muted,
  Notice,
  Paging,
  tint,
  useRefresh,
  type Audience,
  type Overview,
  type Subscriber,
} from "./shared";

type Open = { type: "new" } | { type: "add" } | { type: "manage"; person: Subscriber };
type Membership = Subscriber["memberships"][number];

function Initials({ email }: { email: string }) {
  const parts = email
    .split("@")[0]
    .split(/[._+-]+/)
    .filter(Boolean);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid size-9 shrink-0 place-items-center rounded-full text-[12px] font-medium uppercase",
        tint(email),
      )}
    >
      {parts
        .slice(0, 2)
        .map((p) => p[0])
        .join("") || "@"}
    </span>
  );
}

export function AudienceDialog({
  mailboxId,
  open,
  close,
  list,
  lists,
  created,
}: {
  mailboxId: string;
  open: Open;
  close: () => void;
  list?: Audience;
  lists?: Audience[];
  created?: (id: string) => void;
}) {
  const trpc = useTRPC();
  const refresh = useRefresh();
  const person = open.type === "manage" ? open.person : undefined;
  const available = lists?.filter((l) => !person?.memberships.some((m) => m.listId === l.id));
  const [groupId, setGroupId] = useState(person ? "" : (list?.id ?? ""));
  const group = available?.find((l) => l.id === groupId) ?? (!lists ? list : undefined);
  const [leaving, setLeaving] = useState<Membership>();
  const [name, setName] = useState("");
  const [emails, setEmails] = useState("");
  const [consent, setConsent] = useState(false);
  const create = useMutation(trpc.newsletters.createList.mutationOptions());
  const add = useMutation(trpc.newsletters.addMembers.mutationOptions());
  const remove = useMutation(trpc.newsletters.remove.mutationOptions());
  const busy = create.isPending || add.isPending || remove.isPending;
  const error = create.error || add.error || remove.error;
  const addresses = person ? [person.email] : emails.split(/[\s,;]+/).filter(Boolean);
  const invalid = addresses.some((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
  const creating = open.type === "new";
  const canAdd = !person || !!available?.length;
  const valid = creating
    ? !!name.trim()
    : leaving || (group && consent && addresses.length && addresses.length <= 1000 && !invalid);
  async function submit() {
    if (!valid || busy) return;
    try {
      if (creating) {
        const { id } = await create.mutateAsync({ mailboxId, name });
        await refresh();
        created?.(id);
        return;
      }
      if (leaving) {
        await remove.mutateAsync({ mailboxId, listId: leaving.listId, memberId: leaving.id });
        toast.success("Unsubscribed from " + leaving.name);
      } else if (group && consent) {
        const { added, skipped } = await add.mutateAsync({
          mailboxId,
          listId: group.id,
          consent,
          emails: addresses,
        });
        toast.success(
          added +
            " added to " +
            group.name +
            (skipped ? " · " + skipped + " duplicate or unsubscribed" : ""),
        );
      }
      await refresh();
      close();
    } catch {
      // Show the mutation error in this dialog.
    }
  }
  return (
    <Dialog open onOpenChange={(v) => !v && !busy && close()}>
      <DialogContent
        showOverlay
        className="max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto rounded-3xl p-6 shadow-2xl"
      >
        <div className="mb-5 flex items-center justify-between">
          {person ? (
            <Initials email={person.email} />
          ) : (
            <span className="grid size-10 place-items-center rounded-xl bg-violet-500/10 text-violet-600 dark:text-violet-300">
              {creating ? <FolderPlus className="size-5" /> : <UserPlus className="size-5" />}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 rounded-full text-muted-foreground"
            disabled={busy}
            onClick={close}
            aria-label="Close"
          >
            <X />
          </Button>
        </div>
        <DialogTitle>
          {creating
            ? "New group"
            : leaving
              ? "Unsubscribe from this group?"
              : person
                ? "Manage groups"
                : "Add subscribers"}
        </DialogTitle>
        <DialogDescription className="mb-5 mt-2 break-words text-[13px] leading-5">
          {creating
            ? "Your subscribers will see this name in the email and its unsubscribe link."
            : leaving
              ? person?.email +
                " will stop receiving " +
                leaving.name +
                ", including pending campaigns. Other groups stay the same."
              : person
                ? person.email
                : "Only add people who signed up. We skip duplicates and previous opt-outs."}
        </DialogDescription>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {creating ? (
            <label className="block text-[13px] font-medium">
              Group name
              <input
                required
                autoFocus
                className={field + " mt-2"}
                value={name}
                maxLength={72}
                placeholder="Product updates"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          ) : (
            !leaving && (
              <>
                {person && (
                  <div className="max-h-52 divide-y divide-border/50 overflow-auto rounded-2xl border border-border/60 px-3">
                    {person.memberships.map((m) => (
                      <div key={m.id} className="flex items-center gap-2 py-3 text-[13px]">
                        <GroupDot name={m.name} />
                        <span className="flex-1 break-words">{m.name}</span>
                        {m.leftAt !== null ? (
                          <span className="text-xs text-muted-foreground">Unsubscribed</span>
                        ) : (
                          <button
                            type="button"
                            className="shrink-0 rounded-lg p-1.5 text-xs text-muted-foreground hover:bg-red-500/10 hover:text-red-500"
                            disabled={busy}
                            aria-label={"Unsubscribe from " + m.name}
                            onClick={() => setLeaving(m)}
                          >
                            Unsubscribe
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {canAdd && (
                  <>
                    {available ? (
                      <div className="space-y-2 text-[13px] font-medium">
                        <p>{person ? "Add to another group" : "Group"}</p>
                        <ListPicker
                          lists={available}
                          value={groupId}
                          onChange={(id) => {
                            setGroupId(id);
                            setConsent(false);
                          }}
                        />
                      </div>
                    ) : (
                      group && (
                        <p className="flex items-center gap-2 rounded-xl bg-foreground/[0.04] p-3 text-[13px]">
                          <GroupDot name={group.name} />
                          {group.name}
                        </p>
                      )
                    )}
                    {!person && (
                      <label className="block text-[13px] font-medium">
                        Email addresses
                        <textarea
                          className={field + " mt-2 min-h-32 resize-y py-3"}
                          value={emails}
                          maxLength={260000}
                          onChange={(e) => {
                            setEmails(e.target.value);
                            setConsent(false);
                          }}
                          placeholder="Paste addresses separated by commas or new lines"
                        />
                        <span
                          className={cn(
                            "mt-1 block text-xs font-normal",
                            invalid || addresses.length > 1000
                              ? "text-red-500"
                              : "text-muted-foreground",
                          )}
                        >
                          {invalid
                            ? "Check the email addresses and remove any names."
                            : format(addresses.length) + " / 1,000 addresses"}
                        </span>
                      </label>
                    )}
                    <label className="flex items-start gap-2.5 text-[13px] leading-5">
                      <input
                        type="checkbox"
                        className="mt-0.5 size-4 shrink-0 cursor-pointer accent-current"
                        checked={consent}
                        disabled={!group}
                        onChange={(e) => setConsent(e.target.checked)}
                      />
                      <span className="break-words">
                        {person ? "This person opted in to " : "These people opted in to "}
                        <strong className="font-medium">{group?.name || "this group"}</strong>.
                      </span>
                    </label>
                  </>
                )}
              </>
            )
          )}
          {error && (
            <Notice>
              {error.message.startsWith("[")
                ? "Check the email addresses and group name."
                : error.message}
            </Notice>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={leaving ? () => setLeaving(undefined) : close}
            >
              {leaving ? "Back" : canAdd ? "Cancel" : "Done"}
            </Button>
            {(canAdd || leaving) && (
              <Button type="submit" className="rounded-xl" disabled={busy || !valid}>
                {creating
                  ? "Create group"
                  : leaving
                    ? "Unsubscribe"
                    : person
                      ? "Add to group"
                      : "Add subscribers"}
              </Button>
            )}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SubscriberRow({
  person,
  selected,
  manage,
}: {
  person: Subscriber;
  selected?: Audience;
  manage: () => void;
}) {
  const groups = person.memberships.filter((m) => m.leftAt === null);
  const current = person.memberships.find((m) => m.listId === selected?.id);
  const active = current ? current.leftAt === null : groups.length > 0;
  return (
    <button
      onClick={manage}
      aria-label={"Manage groups for " + person.email}
      className="group grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-t border-border/50 px-3 py-3.5 text-left text-[13px] hover:bg-foreground/[0.025] lg:grid-cols-[minmax(0,1fr)_34%_110px_105px_28px] lg:px-4"
    >
      <span className="flex min-w-0 items-center gap-3">
        <Initials email={person.email} />
        <span className="min-w-0">
          <span className="block truncate font-medium" title={person.email}>
            {person.email}
          </span>
          <span className="block text-xs text-muted-foreground lg:hidden">
            {active ? "Active" : "Unsubscribed"} · {dateText(person.joinedAt)}
          </span>
        </span>
      </span>
      <span className="col-start-1 row-start-2 flex min-w-0 flex-wrap items-center gap-1.5 pl-12 lg:col-auto lg:row-auto lg:pl-0">
        {groups.slice(0, 2).map((m) => (
          <span
            key={m.id}
            className={cn(
              "max-w-full truncate rounded-lg px-2.5 py-1 text-xs font-medium",
              tint(m.name),
            )}
            title={m.name}
          >
            {m.name}
          </span>
        ))}
        {groups.length > 2 && (
          <span className="text-xs text-muted-foreground">+{groups.length - 2}</span>
        )}
        {!groups.length && <span className="text-xs text-muted-foreground">No active groups</span>}
      </span>
      <span className="hidden items-center gap-2 text-xs lg:flex">
        <span
          className={cn("size-1.5 rounded-full", active ? "bg-emerald-500" : "bg-foreground/25")}
        />
        {active ? "Active" : "Unsubscribed"}
      </span>
      <span className="hidden text-xs tabular-nums text-muted-foreground lg:block">
        {dateText(person.joinedAt)}
      </span>
      <span className="col-start-2 row-start-1 grid size-7 place-items-center rounded-lg text-muted-foreground group-hover:bg-foreground/5 group-hover:text-foreground lg:col-auto lg:row-auto">
        <Ellipsis className="size-4" />
      </span>
    </button>
  );
}

export function Subscribers({
  data,
  selected,
  select,
  newList,
}: {
  data: Overview;
  selected?: Audience;
  select: (id: string) => void;
  newList: () => void;
}) {
  const [search, setSearch] = useState("");
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<"all" | "active" | "unsubscribed">("all");
  const [offset, setOffset] = useState(0);
  const [dialog, setDialog] = useState<Open>();
  const trpc = useTRPC();
  const query = useQuery(
    trpc.newsletters.subscribers.queryOptions({
      mailboxId: data.mailboxId,
      listId: selected?.id,
      offset,
      status,
      email: email || undefined,
    }),
  );
  const counts = selected ?? data.directory;
  const clear = !!email && email === search.trim();
  const all = counts.active + counts.unsubscribed;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 pb-4 pt-6">
        <div className="min-w-0 flex-1 sm:max-w-64">
          <ListPicker
            lists={data.lists}
            value={selected?.id ?? ""}
            all={data.directory.active}
            onChange={select}
          />
        </div>
        <Button size="sm" className="rounded-xl" variant="ghost" onClick={newList}>
          <FolderPlus />
          New group
        </Button>
        <form
          role="search"
          className="relative order-last flex w-full items-center sm:ml-auto sm:w-56 lg:order-none"
          onSubmit={(e) => {
            e.preventDefault();
            setOffset(0);
            setEmail(search.trim());
          }}
        >
          <Search className="absolute left-3 size-4 text-muted-foreground" />
          <input
            type="email"
            aria-label="Find subscriber by email"
            placeholder="Find by email"
            maxLength={254}
            value={search}
            className={cn(field, "pl-9 pr-10")}
            onChange={(e) => {
              setSearch(e.target.value);
              if (!e.target.value) {
                setEmail("");
                setOffset(0);
              }
            }}
          />
          {search && (
            <button
              type={clear ? "button" : "submit"}
              aria-label={clear ? "Clear search" : "Search subscribers"}
              className="absolute right-1 rounded-lg p-2 hover:bg-foreground/5"
              onClick={
                clear
                  ? () => {
                      setEmail("");
                      setSearch("");
                      setOffset(0);
                    }
                  : undefined
              }
            >
              {clear ? <X className="size-4" /> : <ArrowRight className="size-4" />}
            </button>
          )}
        </form>
        <Button
          className="w-full rounded-xl sm:ml-auto sm:w-auto lg:ml-0"
          onClick={() => setDialog({ type: "add" })}
        >
          <Plus />
          Add subscribers
        </Button>
      </div>
      <div className="mb-4 flex gap-1 overflow-x-auto text-xs">
        {(["all", "active", "unsubscribed"] as const).map((key) => (
          <button
            key={key}
            aria-pressed={status === key}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 font-medium capitalize text-muted-foreground hover:text-foreground aria-pressed:bg-foreground/[0.06] aria-pressed:text-foreground sm:px-3"
            onClick={() => {
              setStatus(key);
              setOffset(0);
            }}
          >
            {key}{" "}
            <span className="tabular-nums opacity-70">
              {format(key === "all" ? all : counts[key])}
            </span>
          </button>
        ))}
      </div>
      {query.error ? (
        <Notice>
          {query.error.message.startsWith("[")
            ? "Enter a complete email address."
            : query.error.message}
        </Notice>
      ) : !query.data ? (
        <p className={muted}>Loading subscribers…</p>
      ) : !query.data.items.length ? (
        <div className="grid justify-items-center gap-2 rounded-2xl border border-dashed py-14">
          <Users className="mb-3 size-6 text-muted-foreground" />
          <h2 className="font-medium">
            {!all ? "Your group is ready" : "No matching subscribers"}
          </h2>
          <p className={muted}>
            {!all
              ? "Add people who opted in to receive your newsletter."
              : "Try another group, status or email address."}
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-border/60">
          <div className="hidden grid-cols-[minmax(0,1fr)_34%_110px_105px_28px] gap-3 bg-foreground/[0.025] px-4 py-3 text-xs font-medium text-muted-foreground lg:grid">
            <span>Subscriber</span>
            <span>Active groups</span>
            <span>Status</span>
            <span>Added</span>
          </div>
          {query.data.items.map((person) => (
            <SubscriberRow
              key={person.email}
              person={person}
              selected={selected}
              manage={() => setDialog({ type: "manage", person })}
            />
          ))}
        </div>
      )}
      <Paging more={!!query.data?.more} offset={offset} onChange={setOffset} />
      {dialog && (
        <AudienceDialog
          mailboxId={data.mailboxId}
          open={dialog}
          list={selected}
          lists={data.lists}
          close={() => setDialog(undefined)}
        />
      )}
    </>
  );
}

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, ListPlus, Plus, Search, UserMinus, Users, X } from "lucide-react";
import { toast } from "sonner";
import { useTRPC } from "@/providers/query-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  dateText,
  field,
  format,
  ListPicker,
  muted,
  Notice,
  Paging,
  useRefresh,
  type Audience,
} from "./shared";

type Open = { type: "new" } | { type: "add" } | { type: "remove"; email: string; id: string };

export function AudienceDialog({
  open,
  close,
  list,
  created,
}: {
  open: Open;
  close: () => void;
  list?: Audience;
  created: (id: string) => void;
}) {
  const trpc = useTRPC();
  const refresh = useRefresh();
  const [name, setName] = useState("");
  const [emails, setEmails] = useState("");
  const [consent, setConsent] = useState(false);
  const create = useMutation(trpc.newsletters.createList.mutationOptions());
  const add = useMutation(trpc.newsletters.addMembers.mutationOptions());
  const remove = useMutation(trpc.newsletters.remove.mutationOptions());
  const busy = create.isPending || add.isPending || remove.isPending;
  const error = create.error || add.error || remove.error;
  const addresses = emails.split(/[\s,;]+/).filter(Boolean);
  const invalid = addresses.some((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
  const title =
    open.type === "new"
      ? "Create mailing list"
      : open.type === "remove"
        ? "Unsubscribe this address?"
        : "Add subscribers";
  async function submit() {
    try {
      if (open.type === "new") {
        const { id } = await create.mutateAsync({ name });
        await refresh();
        created(id);
        return;
      }
      if (!list) return;
      if (open.type === "add" && consent) {
        const { added, skipped } = await add.mutateAsync({
          listId: list.id,
          consent,
          emails: addresses,
        });
        toast.success(
          added + " added" + (skipped ? " · " + skipped + " duplicate or unsubscribed" : ""),
        );
      } else if (open.type === "remove") {
        await remove.mutateAsync({ listId: list.id, memberId: open.id });
        toast.success("Subscriber removed from " + list.name);
      }
      await refresh();
      close();
    } catch {
      /* Mutation errors are displayed within the dialog. */
    }
  }
  return (
    <Dialog open onOpenChange={(v) => !v && !busy && close()}>
      <DialogContent
        showOverlay
        className="grid max-h-[90dvh] w-[calc(100%-2rem)] gap-3 overflow-y-auto rounded-2xl"
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="mb-3 break-words leading-5">
          {open.type === "new"
            ? "Subscribers will see this name in your emails and unsubscribe footer."
            : open.type === "remove"
              ? open.email +
                " will stop receiving " +
                list?.name +
                ", including any pending newsletters."
              : "Add people who signed up for " +
                list?.name +
                ". Duplicates and past opt-outs are skipped."}
        </DialogDescription>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {open.type === "new" ? (
            <label className="block text-sm">
              List name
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
            open.type === "add" && (
              <>
                <label className="block text-sm">
                  Email addresses
                  <textarea
                    autoFocus
                    className={field + " mt-2 min-h-36 resize-y py-3"}
                    value={emails}
                    onChange={(e) => setEmails(e.target.value)}
                    placeholder="Paste up to 1,000 addresses, separated by commas or new lines"
                  />
                </label>
                <p className={muted}>
                  {invalid
                    ? "Check the email addresses and remove any names."
                    : format(addresses.length) + " / 1,000 addresses"}
                </p>
                <label className="flex items-start gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-current"
                    checked={consent}
                    onChange={(e) => setConsent(e.target.checked)}
                  />
                  These people opted in to receive this newsletter.
                </label>
              </>
            )
          )}
          {error && (
            <Notice>
              {error.message.startsWith("[")
                ? "Check the email addresses and list name."
                : error.message}
            </Notice>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={
                busy ||
                (open.type === "new"
                  ? !name.trim()
                  : open.type === "add" &&
                    (!consent || !addresses.length || addresses.length > 1000 || invalid))
              }
            >
              {open.type === "new"
                ? "Create list"
                : open.type === "add"
                  ? "Add subscribers"
                  : "Unsubscribe"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function Subscribers({
  lists,
  selected,
  select,
  newList,
}: {
  lists: Audience[];
  selected: Audience;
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
      listId: selected.id,
      offset,
      status,
      email: email || undefined,
    }),
  );
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 py-5">
        <div className="w-full sm:max-w-64">
          <ListPicker lists={lists} value={selected.id} onChange={select} />
        </div>
        <Button variant="ghost" size="sm" onClick={newList}>
          <ListPlus />
          New list
        </Button>
        <form
          role="search"
          className="relative order-last w-full sm:order-none sm:ml-auto sm:max-w-56"
          onSubmit={(e) => {
            e.preventDefault();
            setOffset(0);
            setEmail(search.trim());
          }}
        >
          <input
            type="email"
            aria-label="Find subscriber by email"
            placeholder="Find by email"
            maxLength={254}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              if (!e.target.value) {
                setEmail("");
                setOffset(0);
              }
            }}
            className={field + " pr-10"}
          />
          {email && email === search.trim() ? (
            <button
              type="button"
              onClick={() => {
                setSearch("");
                setEmail("");
                setOffset(0);
              }}
              className="absolute inset-y-0 right-0 px-3 text-muted-foreground"
              aria-label="Clear search"
            >
              <X className="size-4" />
            </button>
          ) : (
            <button
              type="submit"
              className="absolute inset-y-0 right-0 px-3 text-muted-foreground"
              aria-label="Search subscribers"
            >
              <Search className="size-4" />
            </button>
          )}
        </form>
        <Button className="ml-auto sm:ml-0" size="sm" onClick={() => setDialog({ type: "add" })}>
          <Plus />
          Add subscribers
        </Button>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
        {(["all", "active", "unsubscribed"] as const).map((key) => (
          <button
            key={key}
            className="rounded-full px-3 py-1.5 capitalize text-muted-foreground hover:text-foreground aria-pressed:bg-foreground/5 aria-pressed:text-foreground"
            aria-pressed={status === key}
            onClick={() => {
              setOffset(0);
              setStatus(key);
            }}
          >
            {key} ·{" "}
            {format(key === "all" ? selected.active + selected.unsubscribed : selected[key])}
          </button>
        ))}
      </div>
      {query.error && (
        <Notice>
          {query.error.message.startsWith("[")
            ? "Enter a complete email address."
            : query.error.message}
        </Notice>
      )}
      {query.isPending && <p className={muted}>Loading subscribers…</p>}
      {query.data && (
        <>
          {!query.data.items.length ? (
            <div className="grid justify-items-center gap-3 py-14 text-center">
              <Users className="size-7 text-muted-foreground" />
              <p className="font-medium">
                {status === "all" && !email ? "Your list is ready" : "No matching subscribers"}
              </p>
              {status === "all" && !email && (
                <Button variant="secondary" onClick={() => setDialog({ type: "add" })}>
                  Add your first subscribers
                </Button>
              )}
            </div>
          ) : (
            query.data.items.map((member) => (
              <div
                key={member.id}
                className="flex items-center gap-3 border-t border-border/60 py-3 text-[13px]"
              >
                <span className="hidden size-9 shrink-0 place-content-center rounded-full bg-foreground/5 font-medium uppercase sm:grid">
                  {member.email.charAt(0)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium" title={member.email}>
                    {member.email}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {member.leftAt
                      ? "Unsubscribed " + dateText(member.leftAt)
                      : "Added " + dateText(member.joinedAt)}
                  </p>
                </div>
                {member.leftAt ? (
                  <span className={muted}>Unsubscribed</span>
                ) : (
                  <span className="flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
                    <Check className="size-4" />
                    Active
                  </span>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={!!member.leftAt}
                  title="Unsubscribe"
                  aria-label={"Unsubscribe " + member.email}
                  onClick={() => setDialog({ type: "remove", ...member })}
                >
                  <UserMinus />
                </Button>
              </div>
            ))
          )}
          <Paging more={query.data.more} offset={offset} onChange={setOffset} />
        </>
      )}
      {dialog && (
        <AudienceDialog
          open={dialog}
          list={selected}
          created={select}
          close={() => setDialog(undefined)}
        />
      )}
    </>
  );
}

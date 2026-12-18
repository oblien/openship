import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, ChevronRight, FileText, Mail, Plus, Users } from "lucide-react";
import { useTRPC } from "@/providers/query-provider";
import { SidebarToggle } from "@/components/ui/sidebar-toggle";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { AudienceDialog, Subscribers } from "@/components/newsletters/audience";
import { Editor } from "@/components/newsletters/editor";
import { Details } from "@/components/newsletters/details";
import {
  dateText,
  format,
  muted,
  Notice,
  Paging,
  Status,
  type Overview,
  type Review,
} from "@/components/newsletters/shared";

type Screen =
  | { view: "campaigns" | "subscribers" }
  | { view: "details"; id: string; review?: Review }
  | { view: "editor"; id?: string };

function Postmark() {
  return (
    <svg
      viewBox="0 0 230 146"
      aria-hidden="true"
      className="pointer-events-none absolute -right-2 top-1/2 hidden h-36 -translate-y-1/2 sm:block"
    >
      <g transform="rotate(10 126 70)">
        <rect x="84" y="18" width="98" height="112" rx="4" fill="#191435" opacity=".1" />
        <rect
          x="81"
          y="14"
          width="98"
          height="112"
          rx="3"
          fill="#fffef7"
          stroke="#fffef7"
          strokeWidth="6"
          strokeDasharray="4 3"
        />
        <rect x="87" y="20" width="86" height="100" rx="2" fill="#b8aaec" />
        <circle cx="130" cy="68" r="32" fill="#e0d9ff" />
        <path d="m102 63 28-22 28 22v29h-56Z" fill="#50447d" />
        <rect x="110" y="49" width="40" height="36" rx="3" fill="#fffef8" />
        <path
          d="M116 57h19m-19 6h27m-27 6h15"
          stroke="#9f8edc"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <path d="m102 63 28 16 28-16v29h-56Z" fill="#7865ba" />
        <path d="m102 92 28-19 28 19" fill="#594698" />
        <path d="M94 30h17m-17 4h10m44 76h18" stroke="#65549b" strokeWidth="1.5" opacity=".8" />
        <path d="m153 31 2.4 6.6 6.6 2.4-6.6 2.4L153 49l-2.4-6.6L144 40l6.6-2.4Z" fill="white" />
      </g>
      <g
        transform="rotate(-10 82 85)"
        stroke="currentColor"
        className="text-[#5b5586] dark:text-[#c0b6f0]"
        fill="none"
        opacity=".65"
      >
        <circle cx="80" cy="85" r="24" />
        <circle cx="80" cy="85" r="20" strokeDasharray="2 2" />
        <path d="m69 86 8 7 14-16" strokeWidth="2" />
        {[78, 85, 92].map((y) => (
          <path key={y} d={"M2 " + y + "c17 -10 30 10 49 0"} />
        ))}
      </g>
    </svg>
  );
}

function Campaigns({
  data,
  onSelect,
  create,
  offset,
  setOffset,
}: {
  data: Overview;
  onSelect: (id: string) => void;
  create: () => void;
  offset: number;
  setOffset: (value: number) => void;
}) {
  return (
    <>
      {data.campaigns.length > 0 ? (
        <>
          <div className="hidden grid-cols-[minmax(0,1fr)_128px_110px_130px_18px] items-center gap-3 px-3 pb-3 pt-6 text-xs font-medium text-muted-foreground md:grid">
            <span>Campaign</span>
            <span>Status</span>
            <span>Recipients</span>
            <span>Date</span>
          </div>
          {data.campaigns.map((c) => {
            const draft = c.state === "draft";
            const Icon = draft ? FileText : Mail;
            return (
              <button
                key={c.id}
                onClick={() => onSelect(c.id)}
                className="group grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-t border-border/60 px-1 py-4 text-left text-[13px] hover:bg-foreground/[0.03] md:grid-cols-[minmax(0,1fr)_128px_110px_130px_18px] md:px-3"
              >
                <span className="flex min-w-0 items-center gap-3">
                  <span className="hidden size-10 shrink-0 place-items-center rounded-xl bg-foreground/[0.05] text-muted-foreground sm:grid">
                    <Icon className="size-[18px]" />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{c.subject}</span>
                    <span className="mt-1 block truncate text-xs text-muted-foreground">
                      {c.list}
                      <span className="md:hidden">
                        {" "}
                        · {dateText(c.finishedAt ?? c.scheduledAt ?? c.createdAt)}
                      </span>
                    </span>
                  </span>
                </span>
                <span>
                  <Status state={c.state} />
                </span>
                <span className="hidden tabular-nums text-muted-foreground md:block">
                  {draft
                    ? "—"
                    : c.state === "sending" || c.state === "paused"
                      ? format(c.submitted) + " / " + format(c.total)
                      : format(c.total)}
                </span>
                <span className="hidden text-muted-foreground md:block">
                  {dateText(c.finishedAt ?? c.scheduledAt ?? c.createdAt)}
                </span>
                <ChevronRight className="hidden size-4 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 md:block" />
              </button>
            );
          })}
        </>
      ) : (
        <div className="mx-auto flex max-w-sm flex-col items-center gap-3 py-16 text-center">
          <div className="mb-2 rounded-2xl bg-foreground/5 p-4">
            <Mail className="size-7 text-muted-foreground" />
          </div>
          <h2 className="text-lg font-medium tracking-tight">
            {data.lists.length ? "Write your first newsletter" : "Start with a mailing list"}
          </h2>
          <p className={muted}>
            {data.lists.length
              ? "Preview your email, then send it now or schedule it for later."
              : "Add people who opted in. Webmail includes a personal unsubscribe link with every newsletter."}
          </p>
          <Button className="mt-2" onClick={create}>
            <Plus />
            {data.lists.length ? "New campaign" : "Create mailing list"}
          </Button>
        </div>
      )}
      <Paging more={data.more} offset={offset} onChange={setOffset} />
    </>
  );
}

export default function NewslettersPage() {
  const trpc = useTRPC();
  const [screen, setScreen] = useState<Screen>({ view: "campaigns" });
  const [offset, setOffset] = useState(0);
  const [listId, setListId] = useState("");
  const [dirty, setDirty] = useState(false);
  const [newList, setNewList] = useState(false);
  const overview = useQuery(
    trpc.newsletters.overview.queryOptions(
      { offset },
      {
        refetchInterval: (q) =>
          screen.view !== "editor" && (q.state.data?.stats.active || q.state.data?.stats.scheduled)
            ? 15_000
            : false,
      },
    ),
  );
  const { data } = overview;
  const editId = screen.view === "editor" ? screen.id : undefined;
  const draft = useQuery(
    trpc.newsletters.campaign.queryOptions({ id: editId ?? "", offset: 0 }, { enabled: !!editId }),
  );
  const home = screen.view === "campaigns" || screen.view === "subscribers";
  const selected = data?.lists.find((l) => l.id === listId) ?? data?.lists[0];
  const active = data?.lists.reduce((total, list) => total + list.active, 0) ?? 0;
  const back = () => {
    if (!dirty || window.confirm("Discard unsaved newsletter changes?"))
      setScreen({ view: "campaigns" });
  };
  const create = () => (data?.lists.length ? setScreen({ view: "editor" }) : setNewList(true));
  return (
    <div className="h-dvh w-full md:p-1 md:pl-0">
      <section className="bg-panelLight dark:bg-panelDark flex h-full min-w-0 flex-col overflow-hidden shadow-sm md:rounded-2xl">
        <header className="flex h-16 shrink-0 items-center gap-2 px-3 sm:px-4">
          <SidebarToggle />
          {!home && (
            <button
              onClick={back}
              aria-label="Back to newsletters"
              className="rounded-lg p-2 hover:bg-foreground/5"
            >
              <ArrowLeft className="size-4" />
            </button>
          )}
          <h1 className="truncate text-base font-medium tracking-tight">
            {home
              ? "Newsletters"
              : screen.view === "details"
                ? "Campaign details"
                : editId
                  ? "Edit draft"
                  : "New campaign"}
          </h1>
          {home && selected && (screen.view === "subscribers" || !!data?.campaigns.length) && (
            <Button className="ml-auto rounded-xl" size="sm" onClick={create}>
              <Plus />
              New campaign
            </Button>
          )}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto" key={screen.view}>
          <div
            className={
              "mx-auto w-full px-4 pb-12 pt-3 sm:px-8 lg:px-10 lg:pt-6 " +
              (home ? "max-w-5xl" : "max-w-6xl")
            }
          >
            {(overview.isPending || (editId && draft.isPending)) && (
              <Skeleton className="h-48 w-full rounded-2xl" />
            )}
            {overview.error && <Notice>{overview.error.message}</Notice>}
            {data && home && (
              <>
                <div className="relative mb-7 flex min-h-36 items-center overflow-hidden rounded-2xl bg-gradient-to-br from-[#f6f5fc] to-[#ebe9f8] px-5 dark:from-[#23222b] dark:to-[#312e40] sm:px-8">
                  <div className="relative z-10 flex w-full max-w-lg gap-6 sm:w-[calc(100%-200px)] sm:gap-12">
                    {(
                      [
                        ["Active subscriptions", active],
                        ["Mailing lists", data.lists.length],
                        ["Scheduled", data.stats.scheduled],
                      ] as const
                    ).map(([label, n]) => (
                      <div key={label} className="min-w-0">
                        <p className="mb-1.5 text-2xl font-medium tabular-nums tracking-tight sm:text-[30px]">
                          {format(n)}
                        </p>
                        <p className="text-xs leading-4 text-[#68657d] dark:text-[#b6b2c7] sm:text-[13px]">
                          {label}
                        </p>
                      </div>
                    ))}
                  </div>
                  <Postmark />
                </div>
                <nav
                  aria-label="Newsletter sections"
                  className="flex gap-6 border-b border-border/60 text-sm"
                >
                  {(["campaigns", "subscribers"] as const).map((tab) => {
                    const Icon = tab === "campaigns" ? Mail : Users;
                    return (
                      <button
                        key={tab}
                        aria-current={screen.view === tab ? "page" : undefined}
                        className="-mb-px flex items-center gap-2 border-b-2 border-transparent pb-3 font-medium capitalize text-muted-foreground hover:text-foreground aria-[current=page]:border-foreground aria-[current=page]:text-foreground"
                        onClick={() => setScreen({ view: tab })}
                      >
                        <Icon className="size-4" />
                        {tab}
                      </button>
                    );
                  })}
                </nav>
                {screen.view === "campaigns" ? (
                  <Campaigns
                    data={data}
                    onSelect={(id) => setScreen({ view: "details", id })}
                    create={create}
                    offset={offset}
                    setOffset={setOffset}
                  />
                ) : selected ? (
                  <Subscribers
                    key={selected.id}
                    lists={data.lists}
                    selected={selected}
                    select={setListId}
                    newList={() => setNewList(true)}
                  />
                ) : (
                  <Button className="mt-6" onClick={create}>
                    Create your first list <ArrowUpRight />
                  </Button>
                )}
              </>
            )}
            {data && screen.view === "details" && (
              <Details
                key={screen.id}
                data={data}
                id={screen.id}
                review={screen.review}
                edit={() => setScreen({ view: "editor", id: screen.id })}
                back={() => {
                  if (offset && data.campaigns.length === 1) setOffset(offset - 25);
                  back();
                }}
              />
            )}
            {data && screen.view === "editor" && selected && (!editId || draft.data) && (
              <Editor
                data={data}
                draft={editId ? draft.data : undefined}
                initialList={selected.id}
                onDirty={setDirty}
                onSave={(id, review) => {
                  setOffset(0);
                  setScreen({ view: "details", id, review });
                }}
              />
            )}
            {editId && draft.error && <Notice>{draft.error.message}</Notice>}
          </div>
        </div>
        {newList && (
          <AudienceDialog
            open={{ type: "new" }}
            close={() => setNewList(false)}
            created={(id) => {
              setNewList(false);
              setListId(id);
              setScreen({ view: "subscribers" });
            }}
          />
        )}
      </section>
    </div>
  );
}

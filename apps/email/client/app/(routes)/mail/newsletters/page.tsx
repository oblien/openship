import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowUpRight,
  CalendarClock,
  ChartNoAxesColumn,
  ChevronRight,
  FileText,
  Mail,
  Plus,
  Users,
} from "lucide-react";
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
  GroupDot,
  muted,
  Notice,
  Paging,
  refreshIn,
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
      className="pointer-events-none absolute right-2 top-1/2 hidden h-32 -translate-y-1/2 lg:block"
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
          <div className="mt-6 overflow-hidden rounded-2xl border border-border/60">
            <div className="hidden grid-cols-[minmax(0,1fr)_132px_132px_114px_22px] items-center gap-4 bg-foreground/[0.025] px-4 py-3 text-xs font-medium text-muted-foreground lg:grid">
              <span>Campaign</span>
              <span>Status</span>
              <span>Submitted</span>
              <span>Date</span>
            </div>
            {data.campaigns.map((c) => {
              const draft = c.state === "draft";
              const report = c.state === "completed" || c.state === "sending" || c.submitted > 0;
              const Icon = draft ? FileText : report ? ChartNoAxesColumn : CalendarClock;
              return (
                <button
                  key={c.id}
                  onClick={() => onSelect(c.id)}
                  className="group grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-t border-border/60 px-3 py-4 text-left text-[13px] hover:bg-foreground/[0.03] lg:grid-cols-[minmax(0,1fr)_132px_132px_114px_22px] lg:gap-4 lg:px-4"
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <span
                      className={
                        "hidden size-10 shrink-0 place-items-center rounded-xl sm:grid " +
                        (report
                          ? "bg-teal-500/10 text-teal-700 dark:text-teal-300"
                          : draft
                            ? "bg-foreground/5 text-muted-foreground"
                            : "bg-blue-500/10 text-blue-600 dark:text-blue-300")
                      }
                    >
                      <Icon className="size-[18px]" />
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">{c.subject}</span>
                      <span className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                        <span className="hidden lg:block [&>span]:size-2 [&>span]:bg-transparent">
                          <GroupDot name={c.list} />
                        </span>
                        <span className="truncate">{c.list}</span>
                        <span className="hidden sm:inline lg:hidden">
                          {" "}
                          · {dateText(c.finishedAt ?? c.scheduledAt ?? c.createdAt)}
                        </span>
                      </span>
                    </span>
                  </span>
                  <span>
                    <Status state={c.state} />
                  </span>
                  <span className="hidden w-28 tabular-nums text-muted-foreground lg:block">
                    {draft ? (
                      "—"
                    ) : (
                      <>
                        <span className="text-foreground">{format(c.submitted)}</span> /{" "}
                        {format(c.total)}
                        <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-foreground/[0.08]">
                          <span
                            className="block h-full rounded-full bg-emerald-500"
                            style={{ width: (c.total ? (c.submitted * 100) / c.total : 0) + "%" }}
                          />
                        </span>
                      </>
                    )}
                  </span>
                  <span className="hidden text-muted-foreground lg:block">
                    {dateText(c.finishedAt ?? c.scheduledAt ?? c.createdAt)}
                  </span>
                  <ChevronRight className="hidden size-4 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 lg:block" />
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <div className="mx-auto flex max-w-sm flex-col items-center gap-3 py-16 text-center">
          <div className="mb-2 rounded-2xl bg-foreground/5 p-4">
            <Mail className="size-7 text-muted-foreground" />
          </div>
          <h2 className="text-lg font-medium tracking-tight">
            {data.lists.length ? "Write your first newsletter" : "Start with a group"}
          </h2>
          <p className={muted}>
            {data.lists.length
              ? "Preview your email, then send it now or schedule it for later."
              : "Add people who opted in. Webmail includes a personal unsubscribe link with every newsletter."}
          </p>
          <Button className="mt-2" onClick={create}>
            <Plus />
            {data.lists.length ? "New campaign" : "Create group"}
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
        refetchOnWindowFocus: screen.view === "campaigns" || screen.view === "subscribers",
        refetchInterval: (q) => {
          const stats = q.state.data?.stats;
          if (screen.view !== "campaigns") return false;
          return stats?.active ? 15_000 : refreshIn(stats?.nextScheduled);
        },
      },
    ),
  );
  const { data } = overview;
  const editId = screen.view === "editor" ? screen.id : undefined;
  const draft = useQuery(
    trpc.newsletters.campaign.queryOptions(
      { mailboxId: data?.mailboxId ?? "", id: editId ?? "", offset: 0 },
      { enabled: !!editId && !!data },
    ),
  );
  const home = screen.view === "campaigns" || screen.view === "subscribers";
  const selected = data?.lists.find((l) => l.id === listId);
  const hasGroups = !!data?.lists.length;
  const back = () => {
    if (!dirty || window.confirm("Discard unsaved newsletter changes?")) {
      setScreen({ view: "campaigns" });
      void overview.refetch();
    }
  };
  const create = () => (hasGroups ? setScreen({ view: "editor" }) : setNewList(true));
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
          {home && hasGroups && (screen.view === "subscribers" || !!data?.campaigns.length) && (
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
              (home ? "max-w-[1110px]" : "max-w-6xl")
            }
          >
            {(overview.isPending || (editId && draft.isPending)) && (
              <Skeleton className="h-48 w-full rounded-2xl" />
            )}
            {overview.error && <Notice>{overview.error.message}</Notice>}
            {data && home && (
              <>
                <div className="relative mb-6 overflow-hidden rounded-3xl bg-gradient-to-br from-[#f6f5fc] to-[#eeecfc] dark:from-[#222129] dark:to-[#2d2a3e]">
                  <div className="grid grid-cols-3 px-2 py-6 sm:px-4 sm:py-8 lg:mr-56">
                    {(
                      [
                        ["Subscribers", data.directory.active, Users],
                        ["Campaigns", data.stats.total, Mail],
                        ["Scheduled", data.stats.scheduled, CalendarClock],
                      ] as const
                    ).map(([label, n, Icon]) => (
                      <div
                        key={label}
                        className="min-w-0 border-[#897ec2]/15 px-2 even:border-x sm:px-7"
                      >
                        <div className="flex items-center gap-2 text-xs font-medium text-[#646079] dark:text-[#c8c4da] sm:text-[13px]">
                          <Icon className="hidden size-4 opacity-80 sm:block" />
                          {label}
                        </div>
                        <p className="mt-2 text-2xl font-semibold tabular-nums tracking-tight sm:text-3xl">
                          {format(n)}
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
                ) : hasGroups ? (
                  <Subscribers
                    key={data.mailboxId + listId}
                    data={data}
                    selected={selected}
                    select={setListId}
                    newList={() => setNewList(true)}
                  />
                ) : (
                  <Button className="mt-6" onClick={create}>
                    Create your first group <ArrowUpRight />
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
            {data && screen.view === "editor" && hasGroups && (!editId || draft.data) && (
              <Editor
                data={data}
                draft={editId ? draft.data : undefined}
                initialList={selected?.id ?? data.lists[0].id}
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
        {newList && data && (
          <AudienceDialog
            key={data.mailboxId}
            mailboxId={data.mailboxId}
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

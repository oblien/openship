import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  ListOrdered,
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
import { CampaignProgress, QueueRate, SubmissionPace } from "@/components/newsletters/progress";
import {
  dateText,
  format,
  type Campaign,
  muted,
  Notice,
  Paging,
  refreshIn,
  Status,
  type Overview,
  type Review,
} from "@/components/newsletters/shared";

type Screen =
  | { view: "campaigns" | "subscribers" | "queue" }
  | { view: "details"; id: string; review?: Review; fromQueue?: boolean };

function Postmark() {
  return (
    <svg
      viewBox="0 0 230 146"
      aria-hidden="true"
      className="pointer-events-none absolute right-2 top-1/2 hidden h-32 -translate-y-1/2 lg:block"
    >
      <g transform="rotate(10 126 70)">
        <rect x="84" y="18" width="98" height="112" rx="4" fill="#151515" opacity=".1" />
        <rect
          x="81"
          y="14"
          width="98"
          height="112"
          rx="3"
          fill="#fafafa"
          stroke="#fafafa"
          strokeWidth="6"
          strokeDasharray="4 3"
        />
        <rect x="87" y="20" width="86" height="100" rx="2" fill="#bababa" />
        <circle cx="130" cy="68" r="32" fill="#e6e6e6" />
        <path d="m102 63 28-22 28 22v29h-56Z" fill="#555555" />
        <rect x="110" y="49" width="40" height="36" rx="3" fill="#fafafa" />
        <path
          d="M116 57h19m-19 6h27m-27 6h15"
          stroke="#999999"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <path d="m102 63 28 16 28-16v29h-56Z" fill="#707070" />
        <path d="m102 92 28-19 28 19" fill="#505050" />
        <path d="M94 30h17m-17 4h10m44 76h18" stroke="#626262" strokeWidth="1.5" opacity=".8" />
        <path d="m153 31 2.4 6.6 6.6 2.4-6.6 2.4L153 49l-2.4-6.6L144 40l6.6-2.4Z" fill="white" />
      </g>
      <g
        transform="rotate(-10 82 85)"
        stroke="currentColor"
        className="text-muted-foreground"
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
  queueOnly,
  onSelect,
  create,
  offset,
  setOffset,
}: {
  data: Overview;
  queueOnly: boolean;
  onSelect: (id: string) => void;
  create: () => void;
  offset: number;
  setOffset: (value: number) => void;
}) {
  return (
    <>
      {queueOnly && (
        <section aria-label="Mailbox sending queue" className="mt-5 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="tabular-nums">
                {data.queue.campaigns
                  ? format(data.queue.remaining) + " remaining"
                  : "Your queue is empty"}
              </span>
              {data.queue.campaigns > 0 && !data.queue.retryAt && (
                <SubmissionPace sample={data.queue} remaining={data.queue.remaining} />
              )}
            </div>
            <QueueRate queue={data.queue} />
          </div>
          <p className={muted}>
            Campaigns take turns and leave room for regular mail within this mailbox’s limit of{" "}
            {format(data.queue.mailboxPerMinute)} sends per minute. Your plan’s limits also apply.
          </p>
        </section>
      )}
      {data.campaigns.length > 0 ? (
        <div className="mt-3">
          <div className="hidden grid-cols-[minmax(0,1fr)_136px_118px_146px_16px] items-center gap-4 border-b border-border/60 px-3 py-3 text-xs text-muted-foreground lg:grid">
            <span>Campaign</span>
            <span>Status</span>
            <span>Progress</span>
            <span className="text-right">Date</span>
          </div>
          {data.campaigns.map((c) => {
            const time = c.finishedAt ?? c.scheduledAt ?? c.createdAt;
            const scheduled = c.state === "scheduled";
            return (
              <button
                key={c.id}
                onClick={() => onSelect(c.id)}
                className="group grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 border-b border-border/50 py-4 text-left text-[13px] transition-colors hover:bg-foreground/[0.025] focus-visible:outline-offset-[-2px] sm:px-3 lg:grid-cols-[minmax(0,1fr)_136px_118px_146px_16px] lg:gap-x-4"
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium" title={c.subject}>
                    {c.subject}
                  </span>
                  <span className="mt-1 block truncate text-xs text-muted-foreground">
                    {c.list}
                  </span>
                </span>
                <Status campaign={c} />
                <span className="col-start-2 row-start-2 flex lg:col-auto lg:row-auto">
                  {c.total ? (
                    <CampaignProgress campaign={c} />
                  ) : (
                    <span className="hidden text-muted-foreground lg:inline">—</span>
                  )}
                </span>
                <time
                  dateTime={new Date(time).toISOString()}
                  className="text-xs tabular-nums text-muted-foreground lg:text-right lg:text-[13px]"
                >
                  {dateText(time)}
                  {scheduled && (
                    <span className="ml-1.5 lg:ml-0 lg:mt-0.5 lg:block lg:text-xs">
                      {new Date(time).toLocaleTimeString(undefined, {
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </span>
                  )}
                </time>
                <ChevronRight className="hidden size-4 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground lg:block" />
              </button>
            );
          })}
        </div>
      ) : queueOnly ? (
        <p className="mt-6 border-t border-border/60 py-6 text-center text-sm text-muted-foreground">
          {offset
            ? "No more campaigns on this page."
            : "Scheduled campaigns appear here when it’s time to send."}
        </p>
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
  const [composer, setComposer] = useState<{ mailboxId: string; draft?: Campaign }>();
  const [newList, setNewList] = useState(false);
  const queueOnly = screen.view === "queue" || (screen.view === "details" && !!screen.fromQueue);
  const overview = useQuery(
    trpc.newsletters.overview.queryOptions(
      { offset, queueOnly },
      {
        refetchOnWindowFocus: !composer && screen.view !== "details",
        refetchInterval: (q) => {
          const data = q.state.data;
          if (composer || screen.view === "details" || screen.view === "subscribers") return false;
          return data?.queue.campaigns ? 8_000 : refreshIn(data?.stats.nextScheduled);
        },
      },
    ),
  );
  const { data } = overview;
  const home = screen.view !== "details";
  const selected = data?.lists.find((l) => l.id === listId);
  const hasGroups = !!data?.lists.length;
  const back = () => {
    setScreen({ view: queueOnly ? "queue" : "campaigns" });
    void overview.refetch();
  };
  const create = () =>
    data && hasGroups ? setComposer({ mailboxId: data.mailboxId }) : setNewList(true);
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
            {home ? "Newsletters" : "Campaign details"}
          </h1>
          {home && hasGroups && (screen.view !== "campaigns" || !!data?.campaigns.length) && (
            <Button className="ml-auto rounded-xl" size="sm" onClick={create}>
              <Plus />
              New campaign
            </Button>
          )}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto" key={screen.view}>
          <div className="mx-auto w-full max-w-[1110px] px-4 pb-12 pt-3 sm:px-8 lg:px-10 lg:pt-6">
            {overview.isPending && <Skeleton className="h-48 w-full rounded-2xl" />}
            {overview.error && <Notice>{overview.error.message}</Notice>}
            {data && home && (
              <>
                <div className="relative mb-7 overflow-hidden rounded-2xl bg-foreground/[0.035]">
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
                        className="min-w-0 border-foreground/[0.08] px-2 even:border-x sm:px-7"
                      >
                        <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground sm:text-[13px]">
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
                  className="flex gap-4 border-b border-border/60 text-[13px] sm:gap-6 sm:text-sm"
                >
                  {(["campaigns", "subscribers", "queue"] as const).map((tab) => {
                    const Icon = { campaigns: Mail, subscribers: Users, queue: ListOrdered }[tab];
                    return (
                      <button
                        key={tab}
                        aria-current={screen.view === tab ? "page" : undefined}
                        className="-mb-px flex items-center gap-2 border-b-2 border-transparent pb-3 font-medium capitalize text-muted-foreground hover:text-foreground aria-[current=page]:border-foreground aria-[current=page]:text-foreground"
                        onClick={() => {
                          setOffset(0);
                          setScreen({ view: tab });
                        }}
                      >
                        <Icon className="hidden size-4 sm:block" />
                        {tab}
                        {tab === "queue" && data.queue.campaigns > 0 && (
                          <span className="rounded-md bg-foreground/[0.07] px-1.5 py-0.5 text-xs tabular-nums">
                            {format(data.queue.campaigns)}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </nav>
                {screen.view !== "subscribers" ? (
                  <Campaigns
                    data={data}
                    queueOnly={queueOnly}
                    onSelect={(id) => setScreen({ view: "details", id, fromQueue: queueOnly })}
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
                key={screen.id + ":" + (screen.review?.revision ?? "")}
                data={data}
                id={screen.id}
                review={screen.review}
                edit={(draft) => setComposer({ mailboxId: data.mailboxId, draft })}
                back={() => {
                  if (offset && data.campaigns.length === 1) setOffset(offset - 25);
                  back();
                }}
              />
            )}
          </div>
        </div>
        {data && composer?.mailboxId === data.mailboxId && (
          <Editor
            key={data.mailboxId}
            data={data}
            draft={composer.draft}
            initialList={selected?.id ?? data.lists[0]?.id ?? ""}
            close={() => setComposer(undefined)}
            onSave={(id, review) => {
              setComposer(undefined);
              setOffset(0);
              setScreen({ view: "details", id, review });
            }}
          />
        )}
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

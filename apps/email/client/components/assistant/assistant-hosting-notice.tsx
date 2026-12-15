import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { MailIcon } from "@/components/icons/mail-icons";
import type { useMailAssistantAvailability } from "@/hooks/use-mail-assistant";

type Availability = Pick<
  NonNullable<ReturnType<typeof useMailAssistantAvailability>>,
  "placement" | "permitted"
>;

function DedicatedMail() {
  return (
    <div className="@container rounded-[26px] bg-[#f3f0fc] dark:bg-[#2a2634]">
      <div className="flex flex-col items-start gap-4 p-5 @xl:flex-row @xl:items-center @xl:p-6">
        <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-[#e5ddff] text-[#664da6] dark:bg-[#42365c] dark:text-[#d6c3ff]">
          <MailIcon name="server" className="size-5" />
        </span>
        <div className="min-w-0 flex-1 space-y-1.5">
          <h3 className="text-sm font-medium">Assistant on Dedicated Mail</h3>
          <p className="text-[13px] leading-relaxed text-[#635975] dark:text-[#c6bed5]">
            Run Assistant on your mail server to summarize threads and draft replies with your AI
            provider.
          </p>
        </div>
        <a
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-white px-4 py-2.5 text-[13px] font-medium text-[#56418e] transition-colors hover:bg-[#e5ddff] dark:bg-[#40374f] dark:text-[#e2d5ff] dark:hover:bg-[#514567]"
          href="https://app.openship.io/billing/plans?product=email&mailProduct=dedicated"
          target="_blank"
          rel="noopener noreferrer"
        >
          View dedicated plans <MailIcon name="arrow-up-right" className="size-4" />
        </a>
      </div>
    </div>
  );
}

export function SharedAssistant({ onConnect }: { onConnect: () => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pb-6">
      <section className="my-auto py-10 text-center">
        <div className="mb-6 flex items-center justify-center -space-x-1.5" aria-hidden="true">
          <span className="-rotate-12 rounded-2xl bg-muted p-3">
            <img src="/claude.png" className="size-7 object-contain" alt="" />
          </span>
          <span className="relative z-10 grid size-16 -translate-y-1 place-items-center rounded-[20px] bg-[#cbd8ff] text-[#233865]">
            <MailIcon name="mcp" className="size-8" />
          </span>
          <span className="rotate-12 rounded-2xl bg-muted p-3">
            <img src="/openai.png" className="size-7 object-contain dark:invert" alt="" />
          </span>
        </div>
        <h3 className="text-xl font-semibold tracking-tight">Bring your own agent</h3>
        <p className="mx-auto mt-2 max-w-64 text-sm leading-relaxed text-muted-foreground">
          Connect Claude, Codex or another MCP client to organize your inbox, draft replies and send mail.
        </p>
        <Button asChild className="mt-5 rounded-full px-5">
          <Link to="/settings/agents#connect" onClick={onConnect}>
            Connect via MCP <MailIcon name="arrow-right" />
          </Link>
        </Button>
        <p className="mx-auto mt-3 flex max-w-72 items-center justify-center gap-1.5 text-xs text-muted-foreground">
          <MailIcon name="shield-check" /> You choose what your agent can do.
        </p>
      </section>
      <DedicatedMail />
    </div>
  );
}

export function AssistantHostingNotice({ placement, permitted }: Availability) {
  if (placement === "standard") return <DedicatedMail />;
  return (
    <p role="status" className="text-[13px] leading-relaxed text-muted-foreground">
      {permitted
        ? "Ask your mail administrator to enable the assistant runtime on your mail server."
        : "Open a mailbox hosted on this dedicated server to use Assistant."}
    </p>
  );
}

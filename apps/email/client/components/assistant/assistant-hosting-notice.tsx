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
    <div className="flex items-start gap-3.5">
      <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-violet-500/10 text-violet-600 dark:text-violet-300">
        <MailIcon name="server" className="size-5" />
      </span>
      <div className="min-w-0 space-y-1.5">
        <h3 className="text-sm font-medium">Assistant on Dedicated Mail</h3>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          Keep Assistant available in webmail on your own cloud server. Connect your AI provider to
          summarize threads and draft replies.
        </p>
        <a
          className="inline-flex items-center gap-1 py-1 text-[13px] font-medium hover:underline underline-offset-4"
          href="https://app.openship.io/billing/plans?product=email&mailProduct=dedicated"
          target="_blank"
          rel="noopener noreferrer"
        >
          View dedicated plans <MailIcon name="arrow-up-right" className="size-5" />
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
          <span className="relative z-10 grid size-16 -translate-y-1 place-items-center rounded-[20px] bg-[#cbd8ff] text-[#233865] ring-4 ring-panelLight dark:ring-panelDark">
            <MailIcon name="mcp" className="size-8" />
          </span>
          <span className="rotate-12 rounded-2xl bg-muted p-3">
            <img src="/openai.png" className="size-7 object-contain dark:invert" alt="" />
          </span>
        </div>
        <h3 className="text-xl font-semibold tracking-tight">Bring your own agent</h3>
        <p className="mx-auto mt-2 max-w-64 text-sm leading-relaxed text-muted-foreground">
          Connect Claude, Codex or another MCP client to search this mailbox and draft replies.
        </p>
        <Button asChild className="mt-5 rounded-xl px-5">
          <Link to="/settings/agents#connect" onClick={onConnect}>
            Connect via MCP <MailIcon name="arrow-right" />
          </Link>
        </Button>
        <p className="mx-auto mt-3 flex max-w-72 items-center justify-center gap-1.5 text-xs text-muted-foreground">
          <MailIcon name="shield-check" /> Every send needs your approval.
        </p>
      </section>
      <div className="border-t border-border/60 pt-5">
        <DedicatedMail />
      </div>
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

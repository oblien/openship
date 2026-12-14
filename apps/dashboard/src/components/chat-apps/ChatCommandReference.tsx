"use client";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useState } from "react";
import { CHAT_COMMANDS, chatCommandUsage, type ChatCommand } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/Tabs";
import { chatAppGuide, COMMAND_DESCRIPTION_KEYS } from "./chat-app-guides";

export function ChatCommandReference() {
  const { t } = useI18n();
  const groups = [
    { key: "assistant", label: t.chatApps.assistant },
    { key: "projects", label: t.chatApps.projectsLogs },
    { key: "deployments", label: t.chatApps.deployments },
    { key: "account", label: t.chatApps.accountHelp },
  ] satisfies { key: ChatCommand["group"]; label: string }[];
  const [group, setGroup] = useState<ChatCommand["group"]>("projects");
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState(false);
  async function copy(command: string) {
    setCopyError(false);
    try {
      await navigator.clipboard.writeText(command);
      setCopied(command);
    } catch {
      /* diagnostics-ignore: Clipboard denial is shown by the copy control. */
      setCopyError(true);
    }
  }
  return (
    <section className="space-y-4" aria-labelledby="chat-command-reference">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="chat-command-reference" className="text-sm font-medium text-foreground">
          {t.chatApps.commandReference}
        </h3>
        <a
          href={`${chatAppGuide()}#commands`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 rounded-md text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {t.chatApps.fullGuide}
          <Icon name="arrow-up-right" className="size-3.5" />
        </a>
      </div>
      <Tabs
        tabs={groups}
        value={group}
        onChange={setGroup}
        size="sm"
        idPrefix="chat-commands"
        ariaLabel={t.chatApps.commandCategories}
      />
      {groups.map(({ key }) => (
        <div
          key={key}
          role="tabpanel"
          id={`chat-commands-panel-${key}`}
          aria-labelledby={`chat-commands-tab-${key}`}
          hidden={group !== key}
        >
          <dl className="divide-y divide-border/40 rounded-2xl bg-card px-5">
            {CHAT_COMMANDS.filter((command) => command.group === key).map((command) => {
              const usage = chatCommandUsage(command);
              return (
                <div
                  key={command.verb}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 py-4 lg:grid-cols-[270px_minmax(0,1fr)_auto]"
                >
                  <dt className="min-w-0 text-foreground">
                    <code dir="ltr" className="block break-words text-xs">
                      {usage}
                    </code>
                  </dt>
                  <dd className="col-start-1 text-xs leading-relaxed text-muted-foreground lg:col-start-2 lg:row-start-1">
                    {t.chatApps[COMMAND_DESCRIPTION_KEYS[command.verb]]}
                  </dd>
                  <dd className="col-start-2 row-start-1 row-end-3 lg:col-start-3 lg:row-end-2">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={interpolate(t.chatApps.copyNamed, { name: usage })}
                      onClick={() => void copy(usage)}
                    >
                      <Icon name={copied === usage ? "check" : "copy"} className="size-3.5" />
                    </Button>
                  </dd>
                </div>
              );
            })}
          </dl>
        </div>
      ))}
      {copyError && (
        <p role="alert" className="text-xs text-muted-foreground">
          {t.chatApps.copyIsUnavailableInThisBrowserSelectTheCommandTextToCopyIt}
        </p>
      )}
      <p role="status" className="sr-only">
        {copied ? interpolate(t.chatApps.copiedNamed, { name: copied }) : ""}
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t.chatApps.replaceBeforeCode}{" "}
        <code dir="ltr" className="text-foreground">
          &lt;project-id&gt;
        </code>{" "}
        {t.chatApps.withAnIdFrom}{" "}
        <code dir="ltr" className="text-foreground">
          /openship projects
        </code>
        {t.chatApps.useExactVerificationCommand}
      </p>
      <details className="group rounded-2xl bg-card px-5 py-4">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
          {t.chatApps.exampleRedeployAProject}
          <Icon
            name="chevron-down"
            className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
          />
        </summary>
        <ol className="mt-4 space-y-3 text-xs leading-relaxed text-muted-foreground">
          <li>
            {t.chatApps.stepOneSend}{" "}
            <code dir="ltr" className="text-foreground">
              /openship projects
            </code>{" "}
            {t.chatApps.copyYourProjectId}
          </li>
          <li>
            {t.chatApps.stepTwoSend}{" "}
            <code dir="ltr" className="text-foreground">
              /openship redeploy &lt;project-id&gt;
            </code>{" "}
            {t.chatApps.reviewActionInReply}
          </li>
          <li>
            {t.chatApps.stepThreeSendReturned}{" "}
            <code dir="ltr" className="text-foreground">
              /openship confirm &lt;code&gt;
            </code>{" "}
            {t.chatApps.confirmWithinFiveMinutes}
          </li>
        </ol>
      </details>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {
          t.chatApps
            .eachPersonUsesTheirOwnApprovedAccessRedeploysAndRestartsNeedConfirmationNoAIIsRe
        }
      </p>
    </section>
  );
}

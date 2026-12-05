"use client";

import type { AssistantAgent, AssistantConversation } from "@repo/contracts";
import { AssistantLink } from "./AssistantLink";
import { SkeletonBlock } from "./AssistantSkeletons";
import { useI18n } from "@/components/i18n-provider";

/** The speaker and the conversation are separate identities, including while loading. */
export function AssistantChatIdentity({
  conversation,
  agent,
  loading,
}: {
  conversation?: AssistantConversation;
  agent?: AssistantAgent | null;
  loading: boolean;
}) {
  const { t } = useI18n();
  const c = t.assistant.chatIdentity;
  if (loading)
    return (
      <div
        role="status"
        aria-label={c.opening}
        aria-busy="true"
        className="flex min-w-0 items-center gap-3"
      >
        <SkeletonBlock className="h-5 w-48 max-w-full" />
      </div>
    );
  const agentId = conversation?.agentId;
  const name = agentId ? (agent?.name ?? c.agent) : c.openshipAssistant;
  const kind = conversation?.automationRunId ? c.automation : agentId ? c.agent : c.general;
  const title = conversation?.title ?? c.newChat;

  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <h1 className="min-w-0 truncate text-xl font-medium text-foreground" title={title}>
        {agentId ? (
          <AssistantLink
            href={`/assistant/agents/${agentId}`}
            className="hover:text-muted-foreground"
          >
            {name}
          </AssistantLink>
        ) : (
          name
        )}
      </h1>
      <span className="shrink-0 rounded-md bg-card px-2 py-1 text-[11px] leading-none text-muted-foreground">
        {kind}
      </span>
    </div>
  );
}

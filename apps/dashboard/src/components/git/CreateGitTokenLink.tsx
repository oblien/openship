"use client";

import { GITLAB_PROVIDER, normalizeGitInstanceUrl } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { cn } from "@/lib/utils";

const tokenPaths = {
  github: "/settings/tokens/new?scopes=repo,read:org&description=OpenShip",
  gitlab: "/-/user_settings/personal_access_tokens?name=OpenShip&scopes=read_api,read_repository",
  gitea: "/user/settings/applications",
};
export function CreateGitTokenLink({
  provider,
  instanceUrl,
  label,
  className,
}: {
  provider: keyof typeof tokenPaths;
  instanceUrl?: string;
  label: string;
  className?: string;
}) {
  const origin =
    provider === "github"
      ? "https://github.com"
      : instanceUrl?.trim()
        ? normalizeGitInstanceUrl(instanceUrl)
        : provider === "gitlab"
          ? GITLAB_PROVIDER.webBaseUrl
          : null;
  if (!origin) return null;
  return (
    <a
      href={origin + tokenPaths[provider]}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
        className,
      )}
    >
      {label}
      <Icon name="arrow-up-right" className="size-3 shrink-0" />
    </a>
  );
}

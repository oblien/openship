import { ASSISTANT_AGENT_TEMPLATES } from "@repo/contracts";
import type { ProductQuestion } from "./product";

export const AGENTS_TITLE = "AI agents, MCP and cloud automation";
export const AGENTS_SUMMARY =
  "Deploy from Claude Code, Codex or Cursor with MCP. Set up an OpenShip agent to investigate failed builds and recover unhealthy services.";

export const AUTOMATIONS_INTRO =
  "Choose an app and a trigger. Your agent investigates with read-only access. You decide whether it reports back, asks before a fix or takes an action you’ve approved.";

export const INCIDENT_EXAMPLES = [
  {
    id: "build",
    title: "Deployment failed",
    icon: "git-branch",
    agent: "Claude Code",
    logo: "claude-icon",
    task: "Inspect the build log and source",
    finding: "The checkout component moved. The build still uses its old import path.",
    action: "Open a draft pull request",
    destination: "GitHub",
    destinationLogo: "github",
    result: "Fix the checkout import",
  },
  {
    id: "health",
    title: "Service unhealthy",
    icon: "activity",
    agent: "Codex",
    logo: "codex-dark",
    task: "Check the service logs",
    finding: "The API stopped responding after a connection timeout. A restart restored service.",
    action: "Restart and verify health",
    destination: "OpenShip",
    destinationLogo: "servers",
    result: "API back online",
  },
] as const;

export const AGENT_PERMISSIONS = {
  title: "Scoped permissions.",
  intro:
    "Specialists start with read-only access. Choose which actions to allow for each app, server and repository. Set separate rules for reading and editing files.",
  review:
    "OpenShip checks permissions on every MCP call. Agents need your approval to expand their access.",
  guide: "/docs/dashboard/assistant#permissions-and-safety",
  link: "How permissions work",
  example: "Example permissions",
  repository: "acme/storefront",
  resources: [
    { label: "Deployment logs", access: "Read-only" },
    { file: "src/checkout.tsx", access: "Read and write" },
    { file: "infra/main.tf", access: "No access" },
  ],
} as const;

export const MCP_TITLE = "Deploy from your editor.";
export const MCP_INTRO =
  "OpenShip’s built-in Model Context Protocol (MCP) server lets your coding agent deploy a repo, follow logs and roll back a release without your SSH keys.";
export const MCP_SETUP =
  "For OpenShip Cloud, use the setup below and approve access in your browser. For Desktop or self-hosting, use the URL in Settings → MCP.";

const endpoint = "https://api.openship.io/api/mcp";
export const MCP_CLIENTS = [
  {
    id: "claude",
    name: "Claude Code",
    file: "Terminal",
    code: `claude mcp add --transport http openship ${endpoint}`,
  },
  {
    id: "codex",
    name: "Codex",
    file: "Terminal",
    code: `codex mcp add openship --url ${endpoint}\ncodex mcp login openship`,
  },
  {
    id: "cursor",
    name: "Cursor",
    file: "~/.cursor/mcp.json",
    code: JSON.stringify({ mcpServers: { openship: { url: endpoint } } }, null, 2),
  },
] as const;

export const AGENT_QUESTIONS: readonly ProductQuestion[] = [
  {
    question: "Where do my agents run?",
    answer:
      "On OpenShip Cloud, choose a paid instance or a connected server. Self-hosted agents run on the OpenShip host or a connected server. Desktop runs them on your computer. Keep the host online for automations.",
  },
  {
    question: "How do I change or revoke access?",
    answer:
      "Edit a specialist’s assigned access in AI Agents. Changing its permissions stops active tasks and pauses linked automations for review. To revoke an MCP client’s access, disconnect it in Settings → MCP → Connected clients.",
  },
  {
    question: "Can an agent change production on its own?",
    answer:
      "New automations start paused. Automatic fixes require explicit approval for the actions you allow. Each run can take one supported action. A failed fix pauses the flow for review.",
  },
  {
    question: "Do I need to enable the built-in assistant to use MCP?",
    answer:
      "No. Connect your MCP client directly to OpenShip and authorize it in your browser. The built-in assistant and its automations are optional.",
  },
];

export const SPECIALISTS_TITLE = "Give each agent a job.";
export const SPECIALISTS_INTRO =
  "Start with a template or create your own specialist. Choose a model and give it instructions for the task.";

const prompts = {
  logs: "Which change caused the API to start returning 500s?",
  security: "Which of my apps use the affected image?",
  devops: "Roll back the last release and check that the API is healthy.",
};

export const SPECIALISTS = ASSISTANT_AGENT_TEMPLATES.map(({ id, name, icon }) => ({
  name,
  icon,
  prompt: prompts[id],
}));

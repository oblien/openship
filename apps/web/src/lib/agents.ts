import { ASSISTANT_AGENT_TEMPLATES } from "@repo/contracts";
import type { ProductQuestion } from "./product";

export const AGENTS_TITLE = "AI agents, MCP and cloud automation";
export const AGENTS_SUMMARY =
  "Give your agent a Git repo and a destination. It can configure the build, set environment variables, deploy your app and check that it’s live.";

export const PROJECT_SETUP = {
  id: "setup",
  title: "Deploy",
  icon: "rocket",
  prompt: "Set up the storefront from main on staging with LOG_LEVEL=info.",
  settings: [
    { label: "Build", value: "npm run build" },
    { label: "Start", value: "npm start" },
    { label: "Port", value: "3000" },
    { label: "Environment", value: "LOG_LEVEL=info" },
  ],
  steps: [
    { name: "GitHub", logo: "github", task: "Connect the storefront repository" },
    { name: "Claude Code", logo: "claude-icon", task: "Detect Next.js and configure the app" },
    { name: "OpenShip", logo: "servers", task: "Deploy and verify the release" },
  ],
  project: "storefront / staging",
  status: "Live",
  result: "Next.js deployed to staging",
  finding: "The app passed its health check on port 3000.",
  guide: { label: "Deploy with an agent", href: "/blog/deploy-with-ai-agent" },
} as const;

export const AUTOMATIONS_INTRO =
  "Choose an app and a trigger. Your agent investigates with read-only access. You decide whether it reports back, asks before a fix or takes an action you’ve approved.";

const notify = {
  name: "Slack",
  logo: "slack-icon",
  task: "Notify <channel>#deploys</channel>",
} as const;

export const INCIDENT_EXAMPLES = [
  {
    id: "build",
    title: "Fix a build",
    icon: "git-branch",
    steps: [
      { name: "Claude Code", logo: "claude-icon", task: "Inspect the build log and source" },
      { name: "GitHub", logo: "github", task: "Open a draft pull request" },
      notify,
    ],
    finding: "The Cart component moved. Checkout still imports it from the old path.",
    project: "storefront / web",
    status: "Draft PR",
    result: "Fix the checkout import",
    guide: { label: "Automate build fixes", href: "/blog/ai-agent-deployment-failures" },
  },
  {
    id: "health",
    title: "Recover",
    icon: "activity",
    steps: [
      { name: "Codex", logo: "codex-dark", task: "Check the service logs" },
      { name: "OpenShip", logo: "servers", task: "Restart and verify health" },
      notify,
    ],
    finding: "The API stopped responding after a connection timeout. A restart restored service.",
    project: "storefront / api",
    status: "Healthy",
    result: "API back online",
    guide: { label: "Set up an automation", href: "/docs/dashboard/assistant#automations" },
  },
] as const;

export const AGENT_WORKFLOWS = [PROJECT_SETUP, ...INCIDENT_EXAMPLES] as const;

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
  "Choose a model, give it instructions and limit its access to the apps, servers and files it needs.";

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

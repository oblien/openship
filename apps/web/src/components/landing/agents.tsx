import Image from "next/image";
import { Icon } from "@repo/ui/icons";
import { PreviewTabs } from "@/components/marketing/preview-tabs";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import "@/components/marketing/agent-preview.css";
import "./agents.css";

const examples = [
  {
    id: "deploy",
    title: "Deploy",
    icon: "rocket",
    prompt: "Deploy the storefront from main.",
    agent: "Claude Code",
    logo: "claude-icon",
    reply: "The new build passed its health check. Version 42 is live on your server.",
    result: "Production",
    resultIcon: "globe",
    detail: "storefront · v42",
  },
  {
    id: "debug",
    title: "Debug",
    icon: "search",
    prompt: "Why is the API failing its health check?",
    agent: "Codex",
    logo: "codex-dark",
    reply: "The API listens on port 3000. The health check still points to port 8080.",
    result: "Read-only",
    resultIcon: "lock",
    detail: "GET /health",
  },
  {
    id: "automate",
    title: "Automate",
    icon: "bolt",
    prompt: "If a build fails, propose a fix.",
    agent: "Claude Code",
    logo: "claude-icon",
    reply: "I found a broken import in the checkout page and opened a draft pull request.",
    result: "Draft pull request",
    resultIcon: "git-branch",
    detail: "storefront · #48",
  },
] as const;

function AgentPreview() {
  const copy = useCopy();
  return (
    <div className="agent-canvas agent-preview">
      <PreviewTabs
        name="agent-task"
        legend={copy("Preview an agent task")}
        options={examples.map(({ id, title, icon }) => ({
          value: id,
          label: copy(title),
          icon,
          controls: `agent-${id}`,
        }))}
      />
      {examples.map(({ id, prompt, agent, logo, reply, result, resultIcon, detail }) => (
        <div className="agent-run" id={`agent-${id}`} key={id}>
          <p className="agent-prompt">{copy(prompt)}</p>
          <div className="agent-reply">
            <div className="agent-speaker">
              <Image
                src={`/provider-logos/${logo}.svg`}
                width={32}
                height={32}
                alt=""
                unoptimized
              />
              <bdi>{agent}</bdi>
              <span dir="ltr">
                <Icon name="mcp" size={17} aria-hidden="true" /> MCP
              </span>
            </div>
            <p>{copy(reply)}</p>
          </div>
          <div className="agent-receipt">
            <Icon name={resultIcon} size={18} aria-hidden="true" />
            {copy(result)}
            <bdi>{detail}</bdi>
          </div>
        </div>
      ))}
    </div>
  );
}

export function Agents() {
  const copy = useCopy();
  return (
    <section id="agents" className="site-container agent-spotlight" aria-labelledby="agents-title">
      <header>
        <h2 id="agents-title" className="spotlight-title">
          {copy.rich("AI agents for <em>your cloud.</em>", { em: (text) => <em>{text}</em> })}
        </h2>
        <p>
          {copy(
            "Deploy from Claude Code, Codex or Cursor with MCP. When a build fails, let an agent find the cause and open a draft pull request.",
          )}
        </p>
        <div className="agent-links">
          <Link className="spotlight-cta" href="/agents">
            {copy("Explore AI agents")} <Icon name="arrow-right" size={17} aria-hidden="true" />
          </Link>
          <Link className="marketing-text-link" href="/agents#mcp">
            {copy("Connect via MCP")} <Icon name="arrow-up-right" size={16} aria-hidden="true" />
          </Link>
        </div>
      </header>
      <AgentPreview />
    </section>
  );
}

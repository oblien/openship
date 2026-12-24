import Image from "next/image";
import { Icon } from "@repo/ui/icons";
import { PreviewTabs } from "@/components/marketing/preview-tabs";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";

function Mark({ name, alt = "" }: { name: string; alt?: string }) {
  return <Image src={`/provider-logos/${name}.svg`} alt={alt} width={36} height={36} unoptimized />;
}

const tools = [
  { name: "mail_search", label: "Search mail", icon: "search" },
  { name: "mail_save_draft", label: "Save a draft", icon: "edit" },
  { name: "mail_prepare_send", label: "Request approval to send", icon: "send" },
] as const;

export function MailAgents() {
  const copy = useCopy();
  return (
    <section
      id="mail-mcp"
      aria-labelledby="mail-mcp-title"
      className="mail-wide-section mail-split"
    >
      <div className="mail-split-copy">
        <h2 id="mail-mcp-title" className="mail-heading mail-delivery-title">
          {copy("Email for your agents.")}
        </h2>
        <p>
          {copy(
            "Connect Claude Code, Codex or another MCP client to one mailbox. Choose what each agent can read, draft or send and when its access expires.",
          )}
        </p>
        <Link className="mail-primary-link" href="/docs/guides/email-webmail/ai-agents">
          {copy("Connect an agent")} <Icon name="arrow-right" size={16} aria-hidden="true" />
        </Link>
      </div>
      <div className="mail-agent-demo">
        <div className="mail-agent-flow" dir="ltr">
          <div>
            <span>
              <Mark name="claude-icon" />
              Claude Code
            </span>
            <span>
              <Mark name="codex-dark" />
              Codex
            </span>
          </div>
          <svg viewBox="0 0 100 64" preserveAspectRatio="none" fill="none" aria-hidden="true">
            <path d="M0 1H20Q42 1 42 17T62 32H100M0 63H20Q42 63 42 47T62 32" />
          </svg>
          <span className="mail-mcp-mark">
            <Mark name="model-context-protocol-icon" alt="MCP" />
          </span>
          <span className="mail-agent-line" />
          <span className="mail-mcp-inbox">
            <Icon name="mail" size={19} aria-hidden="true" />
            team@acme.dev
          </span>
        </div>
        <dl>
          {tools.map(({ name, label, icon }) => (
            <div key={name}>
              <dt>
                <Icon name={icon} size={17} aria-hidden="true" />
                {copy(label)}
              </dt>
              <dd>
                <code dir="ltr">{name}</code>
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

// Webmail connections and server rules are configured independently.
const inboxChannels = [
  { name: "Slack", logo: "slack-icon" },
  { name: "Telegram", logo: "telegram" },
  { name: "Discord", logo: "discord-icon" },
  { name: "Webhooks", icon: "webhook" },
] as const;

const alertModes = [
  {
    value: "server",
    label: "Server rules",
    icon: "server",
    channels: [
      ...inboxChannels,
      { name: "Microsoft Teams", logo: "microsoft-teams" },
      { name: "Email", icon: "mail" },
      { name: "X (public)", logo: "x" },
    ],
    description:
      "Watch a mailbox or an entire domain. Filter by sender or subject and route matches to your verified channels.",
    href: "/docs/dashboard/emails#notifications",
  },
  {
    value: "webmail",
    label: "Webmail",
    icon: "inbox",
    channels: inboxChannels,
    description:
      "Get a count of new messages that match your filters. Custom webhooks are available on Dedicated Mail and standalone Webmail.",
    href: "/docs/guides/email-webmail#get-new-mail-alerts-in-webmail",
  },
] as const;

export function MailNotifications() {
  const copy = useCopy();
  return (
    <section
      id="mail-notifications"
      aria-labelledby="mail-notifications-title"
      className="mail-wide-section mail-alerts"
    >
      <h2 id="mail-notifications-title" className="mail-heading">
        {copy("Mail alerts where you work.")}
      </h2>
      <PreviewTabs
        name="mail-alert-mode"
        legend={copy("Mail notifications")}
        options={alertModes.map(({ value, label, icon }) => ({
          value,
          label: copy(label),
          icon,
          controls: `mail-alerts-${value}`,
        }))}
      />
      {alertModes.map(({ value, description, channels, href }) => (
        <div className="mail-alert-details" key={value} id={`mail-alerts-${value}`}>
          <p className="mail-intro">{copy(description)}</p>
          <ul className="mail-channel-list">
            {channels.map((channel) => (
              <li key={channel.name}>
                <span aria-hidden="true">
                  {"logo" in channel ? <Mark name={channel.logo} /> : <Icon name={channel.icon} size={32} />}
                </span>
                {copy(channel.name)}
              </li>
            ))}
          </ul>
          <Link className="mail-inline-link" href={href}>
            {copy("Set up alerts")} <Icon name="arrow-right" size={16} aria-hidden="true" />
          </Link>
        </div>
      ))}
    </section>
  );
}

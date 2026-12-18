import type { Metadata, ResolvingMetadata } from "next";
import Image from "next/image";
import { getLocale } from "next-intl/server";
import { CLOUD_DASHBOARD_URL } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { BotAvatarArtwork } from "@repo/ui/illustrations";
import { Footer, Navbar } from "@/components/landing";
import { CodeBlock } from "@/components/marketing/code-block";
import { MarketingCta } from "@/components/marketing/marketing-cta";
import { PreviewTabs } from "@/components/marketing/preview-tabs";
import { ProductQuestions } from "@/components/marketing/product-overview";
import { StructuredData } from "@/components/marketing/structured-data";
import { Link } from "@/i18n/Link";
import { getCopy } from "@/i18n/copy-server";
import { localizedMetadata } from "@/i18n/metadata";
import { localizedHref } from "@/i18n/routing";
import { useCopy } from "@/i18n/use-copy";
import {
  AGENTS_TITLE,
  AGENTS_SUMMARY,
  AGENT_PERMISSIONS,
  AGENT_QUESTIONS,
  MCP_CLIENTS,
  MCP_INTRO,
  MCP_SETUP,
  MCP_TITLE,
  SPECIALISTS,
  SPECIALISTS_INTRO,
  SPECIALISTS_TITLE,
} from "@/lib/agents";
import { SITE_URL } from "@/lib/sitemap-builder";
import { inheritSocialImages } from "@/lib/social-metadata";
import { AutomationPreview } from "./automation-preview";
import "@/components/marketing/agent-preview.css";
import "./agents.css";

const path = "/agents";

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const preview = { title: `${AGENTS_TITLE} — OpenShip`, description: AGENTS_SUMMARY };
  return localizedMetadata(
    await inheritSocialImages(
      {
        title: AGENTS_TITLE,
        description: AGENTS_SUMMARY,
        alternates: { canonical: path },
        openGraph: { ...preview, url: path, type: "website" },
        twitter: { ...preview, card: "summary_large_image" },
      },
      parent,
    ),
  );
}

function Specialists() {
  const copy = useCopy();
  return (
    <section className="agent-specialists" aria-labelledby="specialists-title">
      <header>
        <h2 id="specialists-title">{copy(SPECIALISTS_TITLE)}</h2>
        <p>{copy(SPECIALISTS_INTRO)}</p>
        <Link
          href="/docs/dashboard/assistant#agents-for-scoped-work"
          className="marketing-text-link"
        >
          {copy("Create a specialist")} <Icon name="arrow-right" size={17} aria-hidden="true" />
        </Link>
      </header>
      <ul>
        {SPECIALISTS.map(({ name, icon, prompt }) => (
          <li key={icon}>
            <BotAvatarArtwork id={icon} />
            <div>
              <h3>{copy(name)}</h3>
              <p>
                <q>{copy(prompt)}</q>
              </p>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ScopedPermissions() {
  const copy = useCopy();
  const permissions = AGENT_PERMISSIONS;
  return (
    <section className="agent-permissions" id="permissions" aria-labelledby="permissions-title">
      <header>
        <h2 id="permissions-title">{copy(permissions.title)}</h2>
        <p>{copy(permissions.intro)}</p>
        <p>{copy(permissions.review)}</p>
        <Link href={permissions.guide} className="marketing-text-link">
          {copy(permissions.link)} <Icon name="arrow-right" size={17} aria-hidden="true" />
        </Link>
      </header>
      <figure>
        <figcaption>
          <Icon name="shield-check" size={30} aria-hidden="true" />
          <div>
            <strong>{copy(permissions.example)}</strong>
            <bdi>{permissions.repository}</bdi>
          </div>
        </figcaption>
        <dl>
          {permissions.resources.map((resource) => {
            const file = "file" in resource;
            return (
              <div key={file ? resource.file : resource.label}>
                <dt>
                  <Icon name={file ? "file-code" : "terminal"} size={19} aria-hidden="true" />
                  {file ? <code dir="ltr">{resource.file}</code> : copy(resource.label)}
                </dt>
                <dd>{copy(resource.access)}</dd>
              </div>
            );
          })}
        </dl>
      </figure>
    </section>
  );
}

function McpSetup() {
  const copy = useCopy();
  return (
    <section className="agent-connect" id="mcp" aria-labelledby="mcp-title">
      <div>
        <Image
          src="/provider-logos/model-context-protocol-icon.svg"
          alt="MCP"
          width={44}
          height={49}
          unoptimized
        />
        <h2 id="mcp-title">{copy(MCP_TITLE)}</h2>
        <p>{copy(MCP_INTRO)}</p>
        <Link href="/docs/mcp" className="spotlight-cta">
          {copy("Read the MCP guide")} <Icon name="arrow-right" size={17} aria-hidden="true" />
        </Link>
      </div>
      <div className="agent-setup">
        <PreviewTabs
          name="mcp-client"
          legend={copy("Choose your MCP client")}
          options={MCP_CLIENTS.map(({ id, name }) => ({
            value: id,
            label: name,
            controls: `mcp-${id}`,
          }))}
        />
        <p>{copy(MCP_SETUP)}</p>
        {MCP_CLIENTS.map(({ id, name, code, file }) => (
          <div key={id} id={`mcp-${id}`} dir="ltr">
            <CodeBlock language={name} filename={file}>
              {code}
            </CodeBlock>
          </div>
        ))}
      </div>
    </section>
  );
}

export default async function AgentsPage() {
  const [locale, copy] = await Promise.all([getLocale(), getCopy()]);
  return (
    <>
      <StructuredData
        data={{
          "@context": "https://schema.org",
          "@type": "WebPage",
          name: copy(AGENTS_TITLE),
          description: copy(AGENTS_SUMMARY),
          url: SITE_URL + localizedHref(path, locale),
          inLanguage: locale,
          isPartOf: { "@id": `${SITE_URL}/#website` },
        }}
      />
      <Navbar />
      <main className="marketing-page">
        <div className="site-container agents-page">
          <header className="agents-intro">
            <h1 className="spotlight-title">
              {copy.rich("Cloud automation <em>with AI agents.</em>", {
                em: (text) => <em>{text}</em>,
              })}
            </h1>
            <p>{copy(AGENTS_SUMMARY)}</p>
            <div className="agent-links">
              <a className="spotlight-cta" href={new URL("/assistant", CLOUD_DASHBOARD_URL).href}>
                {copy("Open AI agents")} <Icon name="arrow-up-right" size={17} aria-hidden="true" />
              </a>
              <a className="marketing-text-link" href="#mcp">
                <Icon name="mcp" size={18} aria-hidden="true" /> {copy("Connect via MCP")}
              </a>
            </div>
          </header>
          <AutomationPreview />
          <Specialists />
          <ScopedPermissions />
          <McpSetup />
          <div className="product-answers">
            <ProductQuestions title="Common questions" description="" questions={AGENT_QUESTIONS} />
          </div>
        </div>
        <MarketingCta />
      </main>
      <Footer />
    </>
  );
}

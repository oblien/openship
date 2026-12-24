import type { AppLocale } from "@repo/core/locale";
import type { Copy } from "@/i18n/copy";
import { localizedHref } from "@/i18n/routing";
import {
  AGENTS_TITLE,
  AGENTS_SUMMARY,
  AGENT_QUESTIONS,
  AUTOMATIONS_INTRO,
  AGENT_WORKFLOWS,
  PROJECT_SETUP,
  INCIDENT_EXAMPLES,
  MCP_TITLE,
  MCP_INTRO,
  MCP_SETUP,
  MCP_CLIENTS,
  SPECIALISTS_TITLE,
  SPECIALISTS_INTRO,
  SPECIALISTS,
} from "./agents";
import { FEATURES, CATEGORY_ORDER, CATEGORY_BLURB, getFeature, featureQuestions } from "./features";
import {
  CLOUD_INTRO,
  CLOUD_TITLE,
  DEPLOYMENT_DESTINATIONS,
  exampleStack,
  PROVIDER_DIRECTORY,
  providerPath,
  type Service,
} from "./cloud-providers";
import { COMPARISONS, comparisonReviewedAt, comparisonName, comparisonRows } from "./comparisons";
import {
  CLOUD_DESCRIPTION,
  CLOUD_QUESTIONS,
  CONTROL_PLANE_MODES,
  homeQuestions,
  PRODUCT_ADVANTAGES,
  PRODUCT_QUESTIONS,
  PROVIDER_QUESTIONS,
  PRODUCT_SUMMARY,
  type ProductQuestion,
} from "./product";
import { SITE_URL } from "./sitemap-builder";
import {
  SELF_HOSTED_COMPARISON_LINKED_FROM,
  SELF_HOSTED_COMPARISON_PATH,
  SELF_HOSTED_LABELS,
  SELF_HOSTED_TITLE,
} from "./self-hosted-comparison";
import { selfHostedComparisonMarkdown } from "./self-hosted-comparison-markdown";

/** Explicit public pages only: this is never a filesystem or URL proxy. */
export const PRODUCT_MARKDOWN_PATHS = [
  "/",
  "/agents",
  "/cloud-providers",
  ...DEPLOYMENT_DESTINATIONS.map(({ id }) => providerPath(id)),
  "/features",
  ...FEATURES.map(({ slug }) => `/features/${slug}`),
  "/compare",
  ...COMPARISONS.map(({ slug }) => `/compare/${slug}`),
  SELF_HOSTED_COMPARISON_PATH,
];

export function productMarkdown(path: string, copy: Copy, locale: AppLocale, freeStatic = false): string | undefined {
  if (!PRODUCT_MARKDOWN_PATHS.includes(path)) return undefined;
  const url = (href: string) => SITE_URL + localizedHref(href, locale);
  const link = (title: string, href: string) => `[${copy(title)}](${url(href)})`;
  const modes = CONTROL_PLANE_MODES.map(
    (mode) =>
      `### ${copy(mode.title)}\n\n${copy(mode.description)}\n\n${link("Get started", mode.href)}`,
  ).join("\n\n");
  const questions = (items: readonly ProductQuestion[]) =>
    items.map(({ question, answer }) => `### ${copy(question)}\n\n${copy(answer)}`).join("\n\n");
  const introduction = `${copy(PRODUCT_SUMMARY)}\n\n## ${copy("Three ways to run OpenShip")}\n\n${modes}`;
  const heading = (title: string) => `# ${title}\n\nURL: ${url(path)}\n\n`;

  if (path === "/") {
    return (
      heading("OpenShip") +
      [
        introduction,
        link("Explore cloud providers", "/cloud-providers"),
        link("AI agents & MCP", "/agents"),
        link("Platform features", "/features"),
        link("Pricing", "/pricing"),
        link("OpenShip documentation", "/docs"),
        `## ${copy("OpenShip at a glance")}`,
        questions(homeQuestions(freeStatic)),
      ].join("\n\n") +
      "\n"
    );
  }

  if (path === "/agents") {
    const workflow = (item: (typeof AGENT_WORKFLOWS)[number]) => {
      const steps = item.steps
        .map(({ task }) => copy(task).replace(/<\/?channel>/g, ""))
        .join(" → ");
      return `### ${copy(item.title)}\n\n${steps}\n\n${copy(item.finding)}`;
    };
    return (
      heading(copy(AGENTS_TITLE)) +
      [
        copy(AGENTS_SUMMARY),
        `## ${copy("Start with a prompt.")}`,
        `> ${copy(PROJECT_SETUP.prompt)}`,
        workflow(PROJECT_SETUP),
        PROJECT_SETUP.settings
          .map(({ label, value }) => `- ${copy(label)} · \`${value}\``)
          .join("\n"),
        link(PROJECT_SETUP.guide.label, PROJECT_SETUP.guide.href),
        `## ${copy("Choose what happens next.")}`,
        copy(AUTOMATIONS_INTRO),
        ...INCIDENT_EXAMPLES.flatMap((item) => [
          workflow(item),
          link(item.guide.label, item.guide.href),
        ]),
        `## ${copy(SPECIALISTS_TITLE)}`,
        copy(SPECIALISTS_INTRO),
        ...SPECIALISTS.map(({ name, prompt }) => `- **${copy(name)}** — ${copy(prompt)}`),
        link("Create a specialist", "/docs/dashboard/assistant#agents-for-scoped-work"),
        `## ${copy(MCP_TITLE)}`,
        copy(MCP_INTRO),
        copy(MCP_SETUP),
        ...MCP_CLIENTS.map(
          ({ name, file, code }) =>
            `### ${name} · ${file}\n\n\`\`\`${file.endsWith(".json") ? "json" : "bash"}\n${code}\n\`\`\``,
        ),
        link("Read the MCP guide", "/docs/mcp"),
        `## ${copy("Common questions")}`,
        questions(AGENT_QUESTIONS),
      ].join("\n\n") +
      "\n"
    );
  }

  const stack = (services: Service[]) =>
    `### ${copy("Example stack")}\n\n` +
    services.map(({ name, detail }) => `- ${name} · ${copy(detail)}`).join("\n");

  if (path === "/cloud-providers") {
    return (
      heading(copy(CLOUD_TITLE)) +
      [
        copy(CLOUD_DESCRIPTION),
        copy(CLOUD_INTRO),
        link("Explore imports", "/features/cloud-imports"),
        ...PROVIDER_DIRECTORY.map((provider) =>
          [
            `## ${copy(provider.name)}`,
            copy(provider.summary),
            stack(provider.stack),
            link(provider.name, provider.href),
            link("Read the guide", provider.guide),
          ].join("\n\n"),
        ),
        `## ${copy("Common questions")}`,
        questions(CLOUD_QUESTIONS),
      ].join("\n\n") +
      "\n"
    );
  }
  const provider = DEPLOYMENT_DESTINATIONS.find(({ id }) => path === providerPath(id));
  if (provider) {
    return (
      heading(copy(provider.headline)) +
      [
        copy(provider.summary),
        copy(provider.setup),
        stack(exampleStack(provider)),
        ...provider.highlights.map(({ title, description, feature }) => {
          const related = getFeature(feature);
          return [
            `## ${copy(title)}`,
            copy(description),
            ...(related ? [link(related.title, `/features/${feature}`)] : []),
          ].join("\n\n");
        }),
        `## ${copy("Common questions")}`,
        questions(PROVIDER_QUESTIONS[provider.id]),
        link("Read the guide", provider.guide),
        link("Explore cloud providers", "/cloud-providers"),
      ].join("\n\n") +
      "\n"
    );
  }

  if (path === "/features") {
    return (
      heading(copy("Platform features")) +
      introduction +
      "\n\n" +
      CATEGORY_ORDER.map(
        (category) =>
          `## ${copy(category)}\n\n${copy(CATEGORY_BLURB[category])}\n\n` +
          FEATURES.filter((feature) => feature.category === category)
            .map(
              (feature) =>
                `- [${copy(feature.title)}](${url(`/features/${feature.slug}`)}.md): ${copy(feature.tagline)}`,
            )
            .join("\n"),
      ).join("\n\n") +
      `\n\n## ${copy("Know the platform")}\n\n${questions(PRODUCT_QUESTIONS)}\n`
    );
  }
  const feature = FEATURES.find((item) => path === `/features/${item.slug}`);
  if (feature) {
    const faq = featureQuestions(feature, freeStatic);
    return (
      heading(copy(feature.title)) +
      [
        copy(feature.tagline),
        copy(feature.summary),
        ...feature.body.map((p) => copy(p)),
        ...feature.highlights.map((item) => `## ${copy(item.title)}\n\n${copy(item.desc)}`),
        ...(feature.availability ? [copy(feature.availability)] : []),
        ...(faq?.length
          ? [
              `## ${copy("Common questions")}`,
              ...faq.map((item) => `### ${copy(item.q)}\n\n${copy(item.a)}`),
            ]
          : []),
        link("Read the guide", feature.guide),
      ].join("\n\n") +
      "\n"
    );
  }
  if (path === "/compare") {
    return (
      heading(copy("Compare OpenShip with other deployment platforms")) +
      introduction +
      "\n\n" +
      Object.values(PRODUCT_ADVANTAGES)
        .map(
          (item) =>
            `## ${copy(item.title)}\n\n${copy(item.description)}\n\n${link("Explore this capability", `/features/${item.feature}`)}`,
        )
        .join("\n\n") +
      `\n\n## ${copy("All comparisons")}\n\n` +
      COMPARISONS.map(
        (item) =>
          `- [${copy("OpenShip vs {name}", { name: comparisonName(item, copy) })}](${url(`/compare/${item.slug}`)}.md): ${copy(item.summary)}`,
      ).join("\n") +
      `\n- [${SELF_HOSTED_TITLE}](${url(SELF_HOSTED_COMPARISON_PATH)}.md): ${copy(SELF_HOSTED_LABELS.linkLabel)}` +
      "\n"
    );
  }
  if (path === SELF_HOSTED_COMPARISON_PATH) {
    return heading(SELF_HOSTED_TITLE) + selfHostedComparisonMarkdown(copy, freeStatic) + "\n";
  }
  const item = COMPARISONS.find((item) => path === `/compare/${item.slug}`)!;
  const name = comparisonName(item, copy);
  const cell = (value: string, figure?: string, values?: Record<string, number>) =>
    `${figure ? `**${copy(figure)}** ` : ""}${copy(value, values)}`
      .replaceAll("|", "\\|")
      .replaceAll("\n", " ");
  return (
    heading(copy("OpenShip vs {name}", { name })) +
    [
      copy(item.summary),
      link("Migrate to OpenShip", item.migration.href),
      ...(item.choose
        ? [
            `## ${copy("Which should you choose?")}\n\n` +
              [item.choose.provider, item.choose.openship, item.choose.both]
                .map((text) => copy(text))
                .join("\n\n"),
          ]
        : []),
      `## ${copy("Why choose OpenShip")}\n\n${copy(item.reason)}`,
      ...item.advantages.map((key) => {
        const advantage = PRODUCT_ADVANTAGES[key];
        return `### ${copy(advantage.title)}\n\n${copy(advantage.description)}\n\n${link("Explore this capability", `/features/${advantage.feature}`)}`;
      }),
      `## ${copy("The practical differences")}\n\n| ${copy("What matters")} | OpenShip | ${name} |\n| --- | --- | --- |\n` +
        comparisonRows(item, freeStatic)
          .map(
            ({ label, ours, oursValues, theirs, figures }) =>
              `| ${cell(label)} | ${cell(ours, figures?.ours, oursValues)} | ${cell(theirs, figures?.theirs)} |`,
          )
          .join("\n"),
      ...(SELF_HOSTED_COMPARISON_LINKED_FROM.includes(item.slug)
        ? [link(SELF_HOSTED_LABELS.linkLabel, SELF_HOSTED_COMPARISON_PATH)]
        : []),
      `## ${copy("Three ways to run OpenShip")}\n\n${modes}`,
      `## ${copy("Where {name} fits", { name })}\n\n${copy(item.strength)}`,
      `## ${copy("Plan your move")}\n\n${copy(item.migration.method)}\n\n${copy(item.migration.preparation)}\n\n${link("Open migration guide", item.migration.href)}`,
      `## ${copy("Check the details")}\n\n${copy("Reviewed on {date}", { date: comparisonReviewedAt(item) })}\n\n` +
        item.sources.map((source) => `- [${copy(source.title)}](${source.href})`).join("\n"),
      link("OpenShip documentation", "/docs"),
    ].join("\n\n") +
    "\n"
  );
}

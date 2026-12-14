import type { Copy } from "@/i18n/copy";
import {
  MARK_LABELS,
  MARK_SYMBOLS,
  SELF_HOSTED_COMPARISON_REVIEWED_AT,
  SELF_HOSTED_CORRECTIONS,
  SELF_HOSTED_CORRECTIONS_URL,
  SELF_HOSTED_DESCRIPTION,
  SELF_HOSTED_DISCLOSURE,
  SELF_HOSTED_FAQ,
  SELF_HOSTED_FEATURE_GROUPS,
  SELF_HOSTED_HOSTED_NOTE,
  SELF_HOSTED_HOSTED_OPTIONS,
  SELF_HOSTED_LABELS as LABELS,
  SELF_HOSTED_LIMITS,
  SELF_HOSTED_PICKS,
  SELF_HOSTED_PROFILES,
  SELF_HOSTED_SOURCES,
  SELF_HOSTED_STRENGTHS,
  SELF_HOSTED_SUMMARY,
  SELF_HOSTED_TOOLS,
  type Cell,
} from "./self-hosted-comparison";

/** The page body as Markdown, after the shared `# title` and `URL:` heading. */
export function selfHostedComparisonMarkdown(copy: Copy): string {
  const date = SELF_HOSTED_COMPARISON_REVIEWED_AT;
  const escape = (value: string) => value.replaceAll("|", "\\|").replaceAll("\n", " ");
  const cell = (item: Cell) => {
    const note = item.note && (item.raw ? item.note : copy(item.note));
    if (item.mark === "text") return escape(note ?? "");
    if (item.mark === "undocumented") return escape(copy(MARK_LABELS.undocumented));
    return escape([MARK_SYMBOLS[item.mark], note].filter(Boolean).join(" "));
  };
  const table =
    `| ${copy(LABELS.feature)} | ${SELF_HOSTED_TOOLS.join(" | ")} |\n` +
    `|${" --- |".repeat(SELF_HOSTED_TOOLS.length + 1)}\n` +
    SELF_HOSTED_FEATURE_GROUPS.map(
      (group) =>
        `| **${escape(copy(group.title))}** |${" |".repeat(SELF_HOSTED_TOOLS.length)}\n` +
        group.rows
          .map((row) => `| ${escape(copy(row.label))} | ${row.cells.map(cell).join(" | ")} |`)
          .join("\n"),
    ).join("\n");
  const hosted =
    `| ${copy(LABELS.option)} | ${copy(LABELS.what)} | ${copy(LABELS.price)} |\n| --- | --- | --- |\n` +
    SELF_HOSTED_HOSTED_OPTIONS.map(
      (item) => `| ${item.option} | ${escape(copy(item.what))} | ${escape(copy(item.price))} |`,
    ).join("\n");
  return [
    `*${copy(LABELS.lastVerified, { date })}. ${copy(SELF_HOSTED_DISCLOSURE)} [${copy(LABELS.report)}](${SELF_HOSTED_CORRECTIONS_URL})*`,
    copy(SELF_HOSTED_DESCRIPTION),
    `## ${copy(LABELS.summary)}\n\n${copy(SELF_HOSTED_SUMMARY.lead)}\n\n` +
      SELF_HOSTED_SUMMARY.points.map((point) => `- ${copy(point)}`).join("\n") +
      `\n\n${copy(SELF_HOSTED_SUMMARY.closing)}`,
    `## ${copy(LABELS.pick)}\n\n` +
      SELF_HOSTED_PICKS.map((item) => `- **${item.tool}:** ${copy(item.text)}`).join("\n"),
    `## ${copy(LABELS.features)}\n\n${copy(LABELS.legend)}\n\n${table}\n\n${copy(LABELS.starsDate, { date })}`,
    `## ${copy(LABELS.hosted)}\n\n${copy(LABELS.hostedDescription, { date })}\n\n${hosted}\n\n${copy(SELF_HOSTED_HOSTED_NOTE)}`,
    `## ${copy(LABELS.stronger)}\n\n` +
      SELF_HOSTED_STRENGTHS.map(
        (item) => `- **${copy(item.topic)}:** ${item.points.map((point) => copy(point)).join(" ")}`,
      ).join("\n"),
    `## ${copy(LABELS.limits)}\n\n` + SELF_HOSTED_LIMITS.map((item) => `- ${copy(item)}`).join("\n"),
    `## ${copy(LABELS.profiles)}\n\n` +
      SELF_HOSTED_PROFILES.map((item) => `**${item.tool}:** ${copy(item.text)}`).join("\n\n"),
    `## ${copy(LABELS.faq)}\n\n` +
      SELF_HOSTED_FAQ.map((item) => `### ${copy(item.question)}\n\n${copy(item.answer)}`).join(
        "\n\n",
      ),
    `## ${copy(LABELS.corrections)}\n\n${copy(SELF_HOSTED_CORRECTIONS)} [${copy(LABELS.report)}](${SELF_HOSTED_CORRECTIONS_URL})`,
    `## ${copy(LABELS.sources)}\n\n${copy(LABELS.sourcesDescription)}\n\n` +
      SELF_HOSTED_SOURCES.map(
        (group) => `### ${group.tool}\n\n` + group.links.map((href) => `- <${href}>`).join("\n"),
      ).join("\n\n"),
  ].join("\n\n");
}

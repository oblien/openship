// Shared by the install tabs, the download page and the docs Markdown. Commands are never translated.
export const INSTALL_METHODS = [
  {
    key: "unix",
    label: "macOS / Linux",
    prompt: "$",
    cmd: "curl -fsSL https://get.openship.io | sh",
  },
  {
    key: "windows",
    label: "Windows",
    prompt: "PS>",
    cmd: "irm https://get.openship.io/windows | iex",
  },
  { key: "npm", label: "npm", prompt: "$", cmd: "npm i -g openship" },
  { key: "pnpm", label: "pnpm", prompt: "$", cmd: "pnpm add -g openship" },
  { key: "yarn", label: "yarn", prompt: "$", cmd: "yarn global add openship" },
  { key: "bun", label: "bun", prompt: "$", cmd: "bun add -g openship" },
] as const;

export type InstallMethod = (typeof INSTALL_METHODS)[number]["key"];

/** The methods `<InstallTabs>` shows: the two install scripts, plus package managers when asked. */
export function installMethods(includePackageManagers = false) {
  return includePackageManagers ? INSTALL_METHODS : INSTALL_METHODS.slice(0, 2);
}

const FENCE = "```";

/** Plain-text list of every install method for Markdown readers such as llms.txt and coding agents. */
export function installCommandsMarkdown(): string {
  return INSTALL_METHODS.map(
    ({ label, key, cmd }) =>
      `${label}:\n\n${FENCE}${key === "windows" ? "powershell" : "bash"}\n${cmd}\n${FENCE}`,
  ).join("\n\n");
}

/**
 * Replace each `<InstallTabs />` line in processed docs text with the install commands.
 * Processed text drops component props, so the Markdown always lists every method.
 */
export function expandInstallTabs(markdown: string): string {
  return markdown.replace(/^([ \t]*)<InstallTabs\b[^>]*?\/>[ \t]*$/gm, (_line, indent: string) =>
    installCommandsMarkdown()
      .split("\n")
      .map((line) => (line ? indent + line : line))
      .join("\n"),
  );
}

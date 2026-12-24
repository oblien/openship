import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { INSTALL_METHODS, expandInstallTabs } from "../src/lib/install-commands";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("install commands", () => {
  test("every install script uses the get.openship.io host", () => {
    for (const { cmd } of INSTALL_METHODS) expect(cmd).not.toContain("git.openship.io");
    expect(INSTALL_METHODS.find(({ key }) => key === "windows")?.cmd).toBe(
      "irm https://get.openship.io/windows | iex",
    );
    expect(read("../../../scripts/install.ps1")).not.toContain("git.openship.io");
  });

  test("processed text without props still lists every method", () => {
    const text = expandInstallTabs("Install:\n\n<InstallTabs />\n");
    expect(text).not.toContain("<InstallTabs");
    for (const { cmd } of INSTALL_METHODS) expect(text).toContain(cmd);
  });

  test("docs Markdown lists the commands instead of the component tag", () => {
    const installation = expandInstallTabs(
      read("../content/docs/getting-started/installation.mdx"),
    );
    expect(installation).not.toContain("<InstallTabs");
    expect(installation).toContain("curl -fsSL https://get.openship.io | sh");
    expect(installation).toContain("irm https://get.openship.io/windows | iex");

    const quickstart = expandInstallTabs(read("../content/docs/getting-started/quickstart.mdx"));
    expect(quickstart).not.toContain("<InstallTabs");
    expect(quickstart).toContain("curl -fsSL https://get.openship.io | sh");
  });

  test("keeps the indentation of a tag inside a step", () => {
    const text = expandInstallTabs("    For self-hosted web:\n\n    <InstallTabs />\n");
    expect(text).toContain("    ```bash\n    curl -fsSL https://get.openship.io | sh\n    ```");
  });
});

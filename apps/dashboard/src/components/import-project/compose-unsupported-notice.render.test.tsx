// No DOM: renderToStaticMarkup runs no effects. The component reads only
// `config.unsupportedCompose` off the deployment context, so a cast stub is enough.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/components/i18n-provider";
import { DeploymentContext } from "@/context/DeploymentContext";
import type { DeploymentContextType } from "@/context/deployment/types";
import type { PrepareComposeUnsupportedField } from "@/lib/api/deploy";
import { ComposeUnsupportedNotice } from "./ComposeUnsupportedNotice";

function render(unsupportedCompose?: PrepareComposeUnsupportedField[]) {
  const value = { config: { unsupportedCompose } } as unknown as DeploymentContextType;
  return renderToStaticMarkup(
    <I18nProvider>
      <DeploymentContext.Provider value={value}>
        <ComposeUnsupportedNotice />
      </DeploymentContext.Provider>
    </I18nProvider>,
  );
}

function text(html: string) {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const user = {
  service: "app",
  field: "user",
  reason: "user is not modeled, the container runs as the image's user.",
};
const secrets = (service: string) => ({
  service,
  field: "secrets",
  reason: "secrets is not modeled, use environment variables instead.",
});

describe("ComposeUnsupportedNotice", () => {
  it("renders nothing when the scan reported no unapplied Compose keys", () => {
    expect(render()).toBe("");
    expect(render([])).toBe("");
  });

  it("tells the operator which Compose options each service deploys without", () => {
    const html = render([user, secrets("app"), secrets("db")]);
    const shown = text(html);
    expect(shown).toContain("Some Compose options will not be applied");
    expect(shown).toContain("user is not modeled, the container runs as the image's user.");
    // Grouped under the service that declared them, in the file's order.
    expect(shown.indexOf(" app ")).toBeGreaterThan(-1);
    expect(shown.indexOf(" app ")).toBeLessThan(shown.indexOf(" db "));
    expect(shown.match(/secrets is not modeled/g)).toHaveLength(2);
    expect(html.match(/<ul/g)).toHaveLength(2);
  });
});

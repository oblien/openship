import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { I18nProvider } from "@/components/i18n-provider";
import { useUpdates } from "./useUpdates";
import { UpdateCenter } from "./UpdateCenter";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("./useUpdates", () => ({
  useUpdates: () => ({
    state: {
      currentVersion: "0.6.9",
      latestVersion: "0.7.0",
      updateAvailable: true,
      advisories: [],
      changelogUrl: "https://openship.io/changelog",
      latestChangelogUrl: "https://openship.io/changelog/v0-6-10",
    },
    runtimeAdvisories: [],
    latest: { version: "0.7.0", tag: "v0.7.0", notes: "newer notes" },
    muted: false,
    desktop: false,
    mode: "selfhosted",
    whatsNewVersion: "0.6.9",
    dismissAdvisory: () => {},
    dismissWhatsNew: () => {},
    beginUpdate: () => {},
    updatePhase: "idle",
    updateProgress: 0,
    updateError: null,
  }),
}));

function UpdateHarness() {
  return <UpdateCenter updates={useUpdates()} />;
}

describe("UpdateCenter changelog links", () => {
  it("sends the post-update toast to that version on the OpenShip website", () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <UpdateHarness />
      </I18nProvider>,
    );

    expect(html).toContain("Updated to OpenShip 0.6.9");
    expect(html).toContain('href="https://openship.io/changelog/v0-6-9"');
    expect(html).not.toContain("github.com/oblien/openship");
  });
});

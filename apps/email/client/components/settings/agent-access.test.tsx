import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { permissions } from "@/lib/agent-setup";
import { AccessFields } from "./agent-access";

function render(options: { requested?: string[]; granted?: string[] } = {}) {
  const html = renderToStaticMarkup(
    <AccessFields scopes={["mail:draft"]} setScopes={() => {}} {...options} />,
  );
  return html.match(/<button [^>]*role="switch"[^>]*>/g) ?? [];
}

it("offers every mailbox action to a draft-only token or Assistant, with direct sending off", () => {
  const switches = render();
  expect(switches).toHaveLength(permissions.length);
  expect(switches[0]).toContain('aria-label="Send email without approval"');
  expect(switches[0]).toContain('aria-checked="false"');
  expect(switches[0]).not.toContain(' disabled=""');
});

it("shows unavailable actions in Manage but restricts OAuth consent to requested scopes", () => {
  const switches = render({ granted: ["mail:draft"] });
  expect(switches).toHaveLength(permissions.length);
  expect(switches[0]).toContain(' disabled=""');
  const requested = render({ requested: ["mail:draft"] });
  expect(requested).toHaveLength(1);
  expect(requested[0]).toContain('aria-label="Save drafts"');
});

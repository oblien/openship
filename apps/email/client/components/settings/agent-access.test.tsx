import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { permissions, sendingSummary, type Scope } from "@/lib/agent-setup";
import { AccessFields } from "./agent-access";

function render(options: { requested?: string[]; granted?: string[]; scopes?: Scope[] } = {}) {
  const html = renderToStaticMarkup(
    <AccessFields scopes={["mail:draft"]} setScopes={() => {}} {...options} />,
  );
  return { html, switches: html.match(/<button [^>]*role="switch"[^>]*>/g) ?? [] };
}

it("offers every mailbox action to a draft-only token or Assistant, with direct sending off", () => {
  const { switches, html } = render();
  expect(html).toContain("Full access");
  expect(switches).toHaveLength(permissions.length);
  expect(switches[0]).toContain('aria-label="Send email without approval"');
  expect(switches[0]).toContain('aria-checked="false"');
  expect(switches[0]).not.toContain(' disabled=""');
});

it("shows unavailable actions in Manage but restricts OAuth consent to requested scopes", () => {
  const { switches, html } = render({ granted: ["mail:draft"] });
  expect(html).not.toContain("Full access");
  expect(switches).toHaveLength(permissions.length);
  expect(switches[0]).toContain(' disabled=""');
  const requested = render({ requested: ["mail:draft"] });
  expect(requested.html).not.toContain("Full access");
  expect(requested.switches).toHaveLength(1);
  expect(requested.switches[0]).toContain('aria-label="Save drafts"');
});

it("keeps newsletter writes tied to read access and warns about bulk sends", () => {
  const requested = ["mail:newsletters", "mail:newsletter-send"];
  expect(render({ requested, scopes: [] }).switches[1]).toContain(' disabled=""');
  const scopes: Scope[] = ["mail:newsletters", "mail:newsletter-send"];
  const { switches, html } = render({ requested, scopes });
  expect(switches[1]).not.toContain(' disabled=""');
  expect(html).toContain("entire groups without review");
  expect(sendingSummary(scopes)).toBe("Can send newsletters without approval");
});

it("shows the consequences of full access and keeps proposals distinct from direct sends", () => {
  const scopes = permissions.map(({ scope }) => scope);
  const { switches, html } = render({ scopes, requested: scopes });
  expect(html).toContain("Clear all");
  expect(html).toContain("permanently delete mail");
  expect(switches.every((button) => button.includes('aria-checked="true"'))).toBe(true);
  expect(sendingSummary(scopes)).toContain("Full mailbox access");
  expect(sendingSummary(["mail:send"])).toBe("You approve each send in Scheduled");
  expect(sendingSummary(["mail:send-direct"])).toBe("Can send without approval");
});

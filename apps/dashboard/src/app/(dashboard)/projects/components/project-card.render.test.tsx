// No DOM needed: renderToStaticMarkup runs no effects, and the row is pure.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/components/i18n-provider";
import { ModalProvider } from "@/context/ModalContext";
import type { Project } from "@/constants/mock";
import ProjectCard from "./ProjectCard";
import ProjectGridCard from "./ProjectGridCard";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

/**
 * Two lies this row used to tell, both seen in the field on one Convex app:
 *
 *   1. With no route at all it printed `<slug>.<baseDomain>` — "convex.opsh.io"
 *      in the Apps list, while that project's own Domains page said "No domain".
 *   2. With a failed latest deploy it printed the green "Live" pill, because the
 *      status derivation returned live on `activeDeploymentId` before it ever
 *      looked at the failure.
 */

const project = (over: Partial<Project> & { primaryDomain?: string | null }) =>
  ({
    id: "p1",
    name: "Convex",
    slug: "convex",
    framework: "docker",
    createdAt: "2026-07-31T00:00:00Z",
    updatedAt: "2026-07-31T00:00:00Z",
    ...over,
  }) as Project & { primaryDomain?: string | null };

function render(p: Project & { primaryDomain?: string | null }) {
  return renderToStaticMarkup(
    <I18nProvider>
      <ModalProvider>
        <ProjectCard project={p} />
      </ModalProvider>
    </I18nProvider>,
  );
}

/** Strip tags so assertions read against what the user actually sees. */
function text(html: string) {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

describe("ProjectCard — hostname", () => {
  it("prints no hostname for a project with no persisted route", () => {
    const out = text(render(project({ activeDeploymentId: "d1" })));
    expect(out).toContain("Convex");
    expect(out).not.toContain("convex.");
    expect(out).not.toContain("opsh.io");
  });

  it("prints the persisted primary route when there is one", () => {
    const out = text(render(project({ primaryDomain: "convex.example.com" })));
    expect(out).toContain("convex.example.com");
  });
});

describe("ProjectCard — status pill", () => {
  it("labels an ordinary failed attempt without inventing an action", () => {
    const html = render(
      project({
        activeDeploymentId: "d1",
        latestDeploymentId: "d2",
        latestDeploymentStatus: "failed",
      }),
    );
    const out = text(html);
    expect(out).toContain("Deploy failed");
    expect(out).not.toContain("Action Required");
    expect(out).not.toContain("Live");
    expect(html).toContain('href="/build/d2"');
    expect(html).not.toContain('data-project-action-required="true"');
  });

  it("reads Failed when the failed deploy is all the project has", () => {
    const out = text(
      render(project({ latestDeploymentId: "d1", latestDeploymentStatus: "failed" })),
    );
    expect(out).toContain("Failed");
    expect(out).not.toContain("Live");
  });

  it("still reads Live for a healthy release", () => {
    const out = text(render(project({ activeDeploymentId: "d1" })));
    expect(out).toContain("Live");
  });

  it("links a genuine action-required badge to the owning deployment screen", () => {
    const out = render(
      project({
        activeDeploymentId: "d1",
        latestDeploymentId: "d2",
        latestDeploymentStatus: "action_required",
        latestDeploymentBlocked: true,
      }),
    );
    expect(out).toContain("Action Required");
    expect(out).toContain('data-project-action-required="true"');
    expect(out).toContain('href="/projects/p1/deployments"');
  });

  it("links a routing action directly to Domains", () => {
    const out = render(
      project({
        activeDeploymentId: "d1",
        latestDeploymentId: "d1",
        latestDeploymentStatus: "ready",
        routingUnsynced: true,
      }),
    );
    expect(out).toContain('href="/projects/p1/domains"');
  });
});


describe("ProjectGridCard — management shortcuts", () => {
  function grid(over: Partial<Project>) {
    return renderToStaticMarkup(
      <I18nProvider><ProjectGridCard project={project(over)} /></I18nProvider>,
    );
  }

  it("links to project services, deployments and logs with persisted counts", () => {
    const html = grid({ activeDeploymentId: "d1", serviceCount: 3, activeVersion: 17 });
    expect(html).toContain('href="/projects/p1/services"');
    expect(html).toContain('href="/projects/p1/deployments"');
    expect(html).toContain('href="/projects/p1/logs"');
    expect(html).toContain('aria-label="Convex: Services"');
    expect(text(html)).toContain("Services 3 Deployments v17 Logs");
    // The whole-card link must not wrap the independently clickable shortcuts.
    for (const anchor of html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/g)) {
      expect(anchor[1]).not.toMatch(/<a\b/);
    }
  });

  it.each([undefined, 0, -1, NaN])("hides the services shortcut when count is %s", (serviceCount) => {
    const html = grid({ serviceCount });
    expect(html).not.toContain('aria-label="Convex: Services"');
    expect(text(html)).toContain("Deployments Logs");
  });

  it("opens topology for a draft with known services", () => {
    const html = grid({ serviceCount: 2 });
    expect(html).toContain('href="/projects/p1/topology"');
    expect(text(html)).toContain("Services 2");
  });
});

describe("ProjectCard stack label", () => {
  it("describes services without guessing their underlying framework", () => {
    expect(render(project({ framework: "unknown", serviceCount: 2 }))).toContain('title="Services"');
    expect(render(project({ framework: "nextjs", serviceCount: 1 }))).toContain('title="Next.js"');
  });
});

// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { projectTabLink } from "./useProjectTabNavigation";
import { projectEnvironmentSlug } from "@/context/project-environments";

it("opens a service and its routing editor in the same project without a server navigation", () => {
  window.history.replaceState(null, "", "/projects/p/services");
  const preventDefault = vi.fn();
  projectTabLink("p", "/projects/p/services/web%2Fapi").onNavigate?.({ preventDefault });
  expect(projectEnvironmentSlug("p", location.pathname)).toEqual(["services", "web/api"]);
  projectTabLink("p", "/projects/p/domains?edit=routing&service=web").onNavigate?.({ preventDefault });
  expect(location.search).toBe("?edit=routing&service=web");
  expect(preventDefault).toHaveBeenCalledTimes(2);
});

it("leaves wizard links, environment switches and stale clicks to the router", () => {
  window.history.replaceState(null, "", "/projects/other");
  const preventDefault = vi.fn();
  for (const href of ["/deploy/abc", "/projects/prefix/services", "/projects/p/services"]) {
    projectTabLink("p", href).onNavigate?.({ preventDefault });
  }
  expect(preventDefault).not.toHaveBeenCalled();
});

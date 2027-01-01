// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { baseDictionary } from "@/i18n";
import { MigrationWizard } from "./MigrationWizard";

const copy = baseDictionary.migration.platform.source;

/** Records each migration flow the wizard evaluates. */
const h = vi.hoisted(() => {
  const loaded: string[] = [];
  const flow = (name: string) => () => {
    loaded.push(name);
    return { [name]: () => <section>{name} content</section> };
  };
  return { loaded, flow };
});

vi.mock("./ServerMigrationWizard", h.flow("ServerMigrationWizard"));
vi.mock("./ProviderImportWizard", h.flow("ProviderImportWizard"));
vi.mock("./PlatformMigrationWizard", h.flow("PlatformMigrationWizard"));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: baseDictionary }),
  interpolate: (text: string) => text,
}));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("downloads only the flow for the source that was chosen", async () => {
  await act(async () =>
    root.render(<MigrationWizard variant="tab" serverId="server" onClose={vi.fn()} />),
  );
  expect(host.textContent).toContain(copy.heading);
  expect(h.loaded).toEqual([]);

  const server = [...host.querySelectorAll("button")].find((button) =>
    button.textContent?.includes(copy.serverName),
  )!;
  await act(async () => server.click());
  await vi.waitFor(() => expect(host.textContent).toContain("ServerMigrationWizard content"));
  expect(h.loaded).toEqual(["ServerMigrationWizard"]);
});

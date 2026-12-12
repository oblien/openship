// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { baseDictionary } from "@/i18n";
import { DeletionModal } from "./DeletionModal";

vi.mock("@/components/i18n-provider", () => ({ useI18n: () => ({ t: baseDictionary }) }));
vi.mock("@/lib/api", () => ({ projectsApi: {} }));
vi.mock("@/lib/api/connections", () => ({ connectionsApi: {} }));

let host: HTMLDivElement;
let root: Root;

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

it.each([false, true])(
  "preserves AWS data by default and sends the explicit wipe choice %s",
  async (wipe) => {
    const onConfirm = vi.fn();
    await act(async () =>
      root.render(
        <DeletionModal
          isOpen
          onClose={() => {}}
          onConfirm={onConfirm}
          projectName="demo"
          managedProvider="aws"
          awsCompose={{
            confirmed: true,
            services: {
              web: { target: "fargate", efs: true },
              db: { target: "postgres" },
              cache: { target: "valkey" },
            },
          }}
        />,
      ),
    );
    expect(host.textContent).toContain("RDS");
    expect(host.textContent).toContain("Valkey");
    expect(host.textContent).toContain("retains EFS");
    const toggle = host.querySelector<HTMLButtonElement>('button[role="checkbox"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    if (wipe) {
      await act(async () => toggle.click());
      expect(host.textContent).toContain("without a final snapshot");
    }
    const name = host.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "demo");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...host.querySelectorAll("button")].at(-1)!.click());
    expect(onConfirm).toHaveBeenCalledWith({
      wipeVolumes: wipe,
      recordOnly: false,
      deleteDnsRecords: false,
    });
  },
);

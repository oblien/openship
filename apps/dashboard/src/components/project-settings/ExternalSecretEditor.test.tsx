// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { baseDictionary } from "@/i18n";
import { ExternalSecretEditor } from "./ExternalSecretEditor";

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api/client", () => ({
  api,
  getApiErrorMessage: (_: unknown, fallback: string) => fallback,
}));
vi.mock("@/components/i18n-provider", () => ({ useI18n: () => ({ t: baseDictionary }) }));

it("edits only the reference in its service scope and allows unlink after the connection disappears", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const reference = { connectionId: "store", path: "billing", field: "password" };
  const onSaved = vi.fn().mockResolvedValue(undefined);
  api.get.mockResolvedValue({ data: { stores: [{ id: "store", name: "Production" }] } });
  api.put.mockResolvedValue({ data: { success: true } });
  try {
    await act(async () =>
      root.render(
        <ExternalSecretEditor
          projectId="project"
          serviceId="web"
          environment="production"
          rows={[{ key: "DB", id: "env-row", externalSecret: reference }]}
          disabled={false}
          onSaved={onSaved}
        />,
      ),
    );
    const edit = host.querySelector("button")!;
    await act(async () => edit.click());
    expect(api.get).toHaveBeenCalledWith(expect.stringContaining("/external-secrets"), {
      params: { serviceId: "web", environment: "production" },
    });
    expect(document.querySelectorAll("form input")).toHaveLength(3);
    await act(async () =>
      document
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    const input = {
      serviceId: "web",
      environment: "production",
      key: "DB",
      previousId: "env-row",
      reference,
    };
    expect(api.put).toHaveBeenCalledWith(expect.stringContaining("/external-secrets"), input);
    expect(onSaved).toHaveBeenCalledOnce();
    api.get.mockResolvedValue({ data: { stores: [] } });
    await act(async () => edit.click());
    expect(document.querySelector('form a[href="/settings?tab=connections"]')).not.toBeNull();
    const unlink = [...document.querySelectorAll<HTMLButtonElement>("form button")].find(
      (button) => button.textContent === baseDictionary.projectSettings.externalSecrets.unlink,
    )!;
    await act(async () => unlink.click());
    expect(api.put).toHaveBeenLastCalledWith(expect.stringContaining("/external-secrets"), {
      ...input,
      reference: null,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

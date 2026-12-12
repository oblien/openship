// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import en from "@/i18n/locales/en/scale.json";
import fr from "@/i18n/locales/fr/scale.json";
import { createExampleDraft } from "./topology";
import { useTopologyStorage } from "./useTopologyStorage";

let dictionary = en;
vi.mock("@/components/i18n-provider", () => ({ useI18n: () => ({ t: { scale: dictionary } }) }));

it("switches language without restoring the saved topology a second time", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const key = "locale-switch-topology";
  const saved = createExampleDraft();
  const dispatch = vi.fn();
  function Editor({ name }: { name: string }) {
    const draft = { ...saved, nodes: saved.nodes.map(node => ({ ...node, name })) };
    useTopologyStorage(key, draft, dispatch);
    return null;
  }

  try {
    localStorage.setItem(key, JSON.stringify(saved));
    await act(async () => root.render(<Editor name="Original" />));
    expect(dispatch).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<Editor name="Unsaved edit" />));
    dictionary = fr;
    await act(async () => root.render(<Editor name="Unsaved edit" />));
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    localStorage.removeItem(key);
    dictionary = en;
    vi.unstubAllGlobals();
  }
});

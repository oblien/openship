// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { DnsRecordCard } from "./dns-record-card";

const record = {
  type: "TXT",
  name: "_dmarc.example.com",
  value: "v=DMARC1; p=reject; rua=mailto:postmaster@example.com",
};
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function render(value = record.value) {
  await act(async () =>
    root.render(
      <I18nProvider>
        <DnsRecordCard label="DMARC" record={{ ...record, value }} />
      </I18nProvider>,
    ),
  );
}
function button() {
  return host.querySelector("button")!;
}
function hasCheck() {
  return !!button().querySelector(".text-success");
}
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("mail DNS record clipboard feedback", () => {
  it("marks the value as copied only after the clipboard write resolves", async () => {
    const write = deferred();
    const spy = vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(write.promise);
    await render();
    await act(async () => button().click());
    expect(spy).toHaveBeenCalledExactlyOnceWith(record.value);
    expect(hasCheck()).toBe(false);
    await act(async () => write.resolve());
    expect(hasCheck()).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(hasCheck()).toBe(false);
  });

  it("prevents duplicate writes while waiting for clipboard permission", async () => {
    const write = deferred();
    const spy = vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(write.promise);
    await render();
    await act(async () => button().click());
    await act(async () => button().click());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(button().getAttribute("aria-disabled")).toBe("true");
    await act(async () => write.resolve());
    expect(hasCheck()).toBe(true);
  });

  it("does not claim a new DNS value was copied by a pending write", async () => {
    const first = deferred();
    vi.spyOn(navigator.clipboard, "writeText").mockReturnValueOnce(first.promise);
    await render();
    await act(async () => button().click());
    await render("v=DMARC1; p=none");
    await act(async () => first.resolve());
    expect(hasCheck()).toBe(false);
  });

  it("reports a failed copy instead of claiming success", async () => {
    const spy = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValueOnce(new Error("Permission denied"));
    await render();
    await act(async () => button().click());
    expect(hasCheck()).toBe(false);
    expect(host.textContent).toContain("Could not copy");
    spy.mockResolvedValueOnce(undefined);
    await act(async () => button().click());
    expect(hasCheck()).toBe(true);
    expect(host.textContent).not.toContain("Could not copy");
  });

  it("copies through the fallback when the Clipboard API is unavailable", async () => {
    vi.spyOn(navigator, "clipboard", "get").mockReturnValue(undefined as never);
    const exec = vi.fn(() => {
      expect(document.querySelector("textarea")?.value).toBe(record.value);
      return true;
    });
    const previous = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", { configurable: true, value: exec });
    try {
      await render();
      await act(async () => button().click());
      expect(exec).toHaveBeenCalledExactlyOnceWith("copy");
      expect(hasCheck()).toBe(true);
      expect(document.querySelector("textarea")).toBeNull();
    } finally {
      if (previous) Object.defineProperty(document, "execCommand", previous);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import DnsRecordCard from "./DnsRecordCard";

const record = {
  type: "TXT" as const,
  host: "_openship-challenge",
  name: "_openship-challenge.example.com",
  value: "verification-token",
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

async function render(onCopy?: (value: string) => void | Promise<void>, currentRecord = record) {
  await act(async () =>
    root.render(
      <I18nProvider>
        <DnsRecordCard record={currentRecord} onCopy={onCopy} />
      </I18nProvider>,
    ),
  );
}
function buttons() {
  return [...host.querySelectorAll("button")];
}
function hasCheck(button: HTMLButtonElement) {
  return !!button.querySelector(".text-success");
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

describe("DNS record clipboard feedback", () => {
  it("waits for the clipboard write before marking a field as copied", async () => {
    const write = deferred();
    const onCopy = vi.fn().mockReturnValue(write.promise);
    await render(onCopy);
    await act(async () => buttons()[0]!.click());
    expect(onCopy).toHaveBeenCalledExactlyOnceWith(record.host);
    expect(hasCheck(buttons()[0]!)).toBe(false);
    await act(async () => write.resolve());
    expect(hasCheck(buttons()[0]!)).toBe(true);
  });

  it("copies each displayed field and clears its confirmation", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await render();
    for (const [index, value] of [record.host, record.name, record.value].entries()) {
      await act(async () => buttons()[index]!.click());
      expect(write).toHaveBeenLastCalledWith(value);
      expect(buttons().filter(hasCheck)).toEqual([buttons()[index]]);
      await act(async () => vi.advanceTimersByTimeAsync(1600));
      expect(buttons().some(hasCheck)).toBe(false);
    }
  });

  it("prevents a second field write while the clipboard is still busy", async () => {
    const pending = deferred();
    const onCopy = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    await render(onCopy);
    await act(async () => buttons()[0]!.click());
    expect(buttons().every((button) => button.getAttribute("aria-disabled") === "true")).toBe(true);
    expect(buttons().every((button) => !button.disabled)).toBe(true);
    await act(async () => buttons()[1]!.click());
    expect(onCopy).toHaveBeenCalledExactlyOnceWith(record.host);
    await act(async () => pending.resolve());
    await act(async () => buttons()[1]!.click());
    expect(onCopy).toHaveBeenLastCalledWith(record.name);
    expect(buttons().filter(hasCheck)).toEqual([buttons()[1]]);
  });

  it("never marks a refreshed record's different value as copied", async () => {
    const pending = deferred();
    const onCopy = vi.fn().mockReturnValue(pending.promise);
    await render(onCopy);
    await act(async () => buttons()[2]!.click());
    await render(onCopy, { ...record, value: "rotated-token" });
    await act(async () => pending.resolve());
    expect(buttons().some(hasCheck)).toBe(false);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("");
  });

  it("does not claim success when the host callback rejects and allows retry", async () => {
    const write = deferred();
    const onCopy = vi.fn().mockReturnValueOnce(write.promise).mockResolvedValue(undefined);
    await render(onCopy);
    buttons()[2]!.focus();
    await act(async () => buttons()[2]!.click());
    expect(buttons()[2]!.getAttribute("aria-disabled")).toBe("true");
    expect(buttons()[2]!.disabled).toBe(false);
    await act(async () => write.reject(new Error("Copy denied")));
    expect(document.activeElement).toBe(buttons()[2]);
    expect(buttons()[2]!.hasAttribute("aria-disabled")).toBe(false);
    expect(buttons().some(hasCheck)).toBe(false);
    expect(host.textContent).toContain("Couldn't copy to the clipboard");
    await act(async () => buttons()[2]!.click());
    expect(hasCheck(buttons()[2]!)).toBe(true);
    expect(host.textContent).not.toContain("Couldn't copy to the clipboard");
  });

  it("does not leave a prior confirmation visible when a new clipboard write fails", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce(undefined);
    await render();
    await act(async () => buttons()[0]!.click());
    expect(hasCheck(buttons()[0]!)).toBe(true);
    write.mockRejectedValueOnce(new Error("Permission denied"));
    await act(async () => buttons()[1]!.click());
    expect(buttons().some(hasCheck)).toBe(false);
    expect(host.textContent).toContain("Couldn't copy to the clipboard");
  });

  it("uses the existing fallback without a Clipboard API", async () => {
    vi.spyOn(navigator, "clipboard", "get").mockReturnValue(undefined as never);
    const exec = vi.fn(() => {
      expect(document.querySelector("textarea")?.value).toBe(record.value);
      return true;
    });
    const previous = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", { configurable: true, value: exec });
    try {
      await render();
      await act(async () => buttons()[2]!.click());
      expect(exec).toHaveBeenCalledExactlyOnceWith("copy");
      expect(hasCheck(buttons()[2]!)).toBe(true);
      expect(document.querySelector("textarea")).toBeNull();
    } finally {
      if (previous) Object.defineProperty(document, "execCommand", previous);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });
});

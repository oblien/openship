// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import CheckoutReturnPage from "./page";

const h = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(h.query) }));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.spyOn(window, "close").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("tries to close the checkout tab and keeps the manual return instructions visible if blocked", () => {
  h.query = "returnTo=https://example.test&checkout=success&organizationId=another";
  act(() => root.render(<I18nProvider><CheckoutReturnPage /></I18nProvider>));
  expect(container.querySelector("a")).toBeNull();
  expect(container.textContent).not.toMatch(/complete|paid|another/i);
  vi.advanceTimersByTime(1500);
  expect(window.close).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("switch back to the original tab");
  container.querySelector("button")!.click();
  expect(window.close).toHaveBeenCalledTimes(2);
});

it("keeps the Desktop return link fixed and waits for a click after cancellation", () => {
  h.query = "desktop=1&canceled=1&returnTo=https://example.test";
  act(() => root.render(<I18nProvider><CheckoutReturnPage /></I18nProvider>));
  vi.advanceTimersByTime(1500);
  expect(window.close).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Return to OpenShip Desktop");
  expect(container.querySelector("a")?.getAttribute("href")).toBe("openship://checkout-return");
});

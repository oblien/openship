// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { navigateToCheckout } from "./checkout-navigation";

const diagnostics = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("@repo/core/diagnostics", () => ({ reportCaughtError: diagnostics.report }));

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

it.each([
  "javascript:alert(1)", "data:text/html,checkout", "http://checkout.stripe.com", "",
  "https://buyer:secret@checkout.stripe.com", "https://checkout.stripe.com:8443",
  "https://checkout.stripe.com.example.test/", "https://other.example.test/",
  "https://api.oblien.com/billing/pay#short",
  "https://api.oblien.com/billing/pay?next=other#" + "a".repeat(43),
  "https://api.oblien.com/other#" + "a".repeat(43),
])(
  "refuses an invalid payment destination before opening a tab: %s", value => {
    const open = vi.spyOn(window, "open");
    const before = window.location.href;
    expect(() => navigateToCheckout(value, true)).toThrow();
    expect(open).not.toHaveBeenCalled();
    expect(window.location.href).toBe(before);
  },
);

it("allows the hosted Oblien payment page with its opaque fragment", () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const url = "https://api.oblien.com/billing/pay#" + "a".repeat(43);
  expect(navigateToCheckout(url, true)).toBe(url);
  expect(open).toHaveBeenCalledExactlyOnceWith(url, "_blank", "noopener,noreferrer");
});

it("opens only the final URL without an opener or referrer, preserving the project", () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const before = window.location.href;
  expect(navigateToCheckout("https://checkout.stripe.com/session", true)).toBe("https://checkout.stripe.com/session");
  expect(open).toHaveBeenCalledExactlyOnceWith("https://checkout.stripe.com/session", "_blank", "noopener,noreferrer");
  expect(window.location.href).toBe(before);
});

it("retains the validated fallback URL if the browser throws when refusing a popup", () => {
  vi.spyOn(window, "open").mockImplementation(() => { throw new Error("Popups refused: https://checkout.stripe.com/private-session"); });
  expect(navigateToCheckout("https://checkout.stripe.com/session", true)).toBe("https://checkout.stripe.com/session");
  expect(diagnostics.report).toHaveBeenCalledExactlyOnceWith(expect.any(Error), "dashboard/lib/checkout-navigation");
  const reported = diagnostics.report.mock.calls[0][0] as Error;
  expect(reported.message).toBe("Browser refused to open hosted checkout");
  expect(reported.message).not.toContain("private-session");
});

it("uses the existing tab when there is no project draft to preserve", () => {
  const open = vi.spyOn(window, "open");
  navigateToCheckout("https://checkout.stripe.com/session", false);
  expect(window.location.href).toBe("https://checkout.stripe.com/session");
  expect(open).not.toHaveBeenCalled();
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReleaseEstimate, type PricingState } from "./ReleaseEstimate";

const pricing: PricingState = {
  loading: false,
  refreshing: false,
  refresh: vi.fn(),
  error: null,
  data: {
    currency: "USD",
    machines: [
      { id: "small", perMinute: 0.005 },
      { id: "large", perMinute: 0.02 },
    ],
    monthly: [
      {
        label: "HTTPS requests",
        quantity: 1,
        unit: "million requests",
        rate: 1,
        perMillionRequests: true,
      },
      { label: "Delivery", quantity: 100, unit: "GB", rate: 0.085, perMillionRequests: true },
      { label: "Storage", quantity: 1, unit: "GB-month", rate: 0.023 },
    ],
    assumptions: "US viewers, 100 GB delivered per million requests.",
    billingNotes: "Before free allowances",
    sources: [],
  },
};
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const amount = (name: string) => host.querySelector(`output[aria-label="${name}"]`)?.textContent;
function slider(label: string) {
  const field = [...host.querySelectorAll("label")].find((el) => el.textContent === label)!;
  return field.control as HTMLInputElement;
}
function readout(label: string) {
  return host.querySelector(`output[for="${slider(label).id}"]`)?.textContent;
}
async function change(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function render(machine = "small", data = pricing.data, pageCache = false) {
  await act(async () =>
    root.render(
      <ReleaseEstimate pricing={{ ...pricing, data }} region="us-east-1" machine={machine} pageCache={pageCache} />,
    ),
  );
}

async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === label,
  )!;
  await act(async () => button.click());
}

it("opens itemized prices from the total and uses a one-to-two minute starting scenario", async () => {
  root = createRoot(host);
  await render();
  const header = host.querySelector("header")!;
  const toggle = header.querySelector("button")!;
  const breakdown = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  expect(toggle.textContent).toContain("Show price breakdown");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(breakdown.hidden).toBe(true);
  expect(host.querySelector('input[type="number"]')).toBeNull();
  expect(readout("Monthly requests")).toBe("100k");
  expect(readout("Monthly builds")).toBe("30");
  expect(amount("Estimated monthly cost")).toBe("$1.12–$1.27");
  await click("Show price breakdown");
  expect(breakdown.hidden).toBe(false);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(readout("Billable minutes per build")).toBe("1–2 min");
  expect(breakdown.querySelector("table")?.textContent).toContain("$1.00 / million requests");
  expect(breakdown.querySelector("table")?.textContent).toContain("$0.005 / min");
  expect(breakdown.textContent).toContain("$0.005–$0.01 per build");
  expect(amount("Monthly build cost")).toBe("$0.15–$0.30");
  await change(slider("Monthly builds"), "20");
  await render("large");
  expect(amount("Monthly build cost")).toBe("$0.40–$0.80");
  await change(slider("Billable minutes per build"), "2");
  expect(readout("Billable minutes per build")).toBe("5–10 min");
  expect(amount("Monthly build cost")).toBe("$2.00–$4.00");
  await click("Hide price breakdown");
  expect(breakdown.hidden).toBe(true);
  await click("Show price breakdown");
  expect(readout("Billable minutes per build")).toBe("5–10 min");
});

it("uses compact readouts with precise accessible counts and keeps the fixed cost at zero traffic", async () => {
  root = createRoot(host);
  await render();
  const requests = slider("Monthly requests");
  await change(requests, "191");
  expect(readout("Monthly requests")).toBe("1.1m");
  expect(requests.getAttribute("aria-valuetext")).toBe("1,100,000");
  expect(amount("Monthly hosting cost")).toBe("$10.47");
  await change(requests, requests.max);
  expect(readout("Monthly requests")).toBe("10m");
  await change(requests, "0");
  await change(slider("Monthly builds"), "0");
  expect(amount("Monthly hosting cost")).toBe("$0.02");
  expect(amount("Monthly build cost")).toBe("$0.00");
  expect(amount("Estimated monthly cost")).toBe("$0.02");
});

it("keeps available unit prices visible and retries a missing rate", async () => {
  root = createRoot(host);
  const data = pricing.data!;
  await render("small", {
    ...data,
    monthly: data.monthly.map((line, i) => (i === 0 ? { ...line, rate: null } : line)),
  });
  await click("Show price breakdown");
  expect(host.querySelector("table")?.textContent).toContain("Unavailable");
  expect(host.querySelector("table")?.textContent).toContain("$0.085 / GB");
  expect(amount("Estimated monthly cost")).toBe("—");
  await click("Retry");
  expect(pricing.refresh).toHaveBeenCalledOnce();
});

it("combines both hosting and build ranges and preserves the traffic selection across views", async () => {
  const data = pricing.data!;
  root = createRoot(host);
  await render("small", {
    ...data,
    monthly: data.monthly.map((meter) =>
      meter.label === "Delivery" ? { ...meter, quantityRange: { min: 50, max: 200 } } : meter,
    ),
    rangeExplanation: "The range assumes 50–200 GB delivered per million requests.",
  });
  expect(amount("Estimated monthly cost")).toBe("$0.70–$2.12");
  const breakdown = document.getElementById(
    host.querySelector("header button")!.getAttribute("aria-controls")!,
  )!;
  const assumptions = [...host.querySelectorAll("p")].find((p) =>
    p.textContent?.includes("50–200 GB delivered"),
  );
  expect(assumptions?.closest("[hidden]")).toBe(breakdown);
  expect(host.querySelector("footer")?.textContent).toBe(
    "Billed monthly for actual usage. Estimate excludes discounts and free allowances.",
  );
  await change(slider("Monthly requests"), "200");
  await click("Show price breakdown");
  expect(assumptions?.closest("[hidden]")).toBeNull();
  expect(host.querySelector("table")?.textContent).toContain("100–400 GB");
  expect(amount("Monthly hosting cost")).toBe("$10.52–$36.02");
  await click("Hide price breakdown");
  expect(amount("Estimated monthly cost")).toBe("$10.67–$36.32");
  expect(readout("Monthly requests")).toBe("2m");
  await change(slider("Monthly requests"), "0");
  await change(slider("Monthly builds"), "0");
  expect(amount("Estimated monthly cost")).toBe("$0.02");
});

it("includes edge cache lookup charges only when page caching is enabled", async () => {
  root = createRoot(host);
  const base = pricing.data!;
  const data = {
    ...base,
    monthly: [
      ...base.monthly,
      {
        label: "CloudFront page cache lookups",
        requiresPageCache: true,
        perMillionRequests: true,
        quantity: 1,
        unit: "million lookups",
        rate: 0.03,
      },
    ],
  };
  await render("small", data);
  const toggle = host.querySelector("button[aria-expanded]") as HTMLButtonElement;
  await act(async () => toggle.click());
  expect(host.textContent).not.toContain("CloudFront page cache lookups");
  await render("small", data, true);
  expect(host.textContent).toContain("CloudFront page cache lookups");
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePlan } from "@repo/core";
import { I18nProvider } from "@/components/i18n-provider";
import { PlanResources } from "./PlanResources";
import type { ApiPlan } from "./PricingCards";

function plan(includedMail?: ApiPlan["includedMail"]): ApiPlan {
  const source = resolvePlan("hobby");
  return {
    ...source,
    features: [...source.features],
    resourceLimits: source.oblienLimits,
    listPrice: { monthly: source.price.monthly },
    effectivePrice: { monthly: source.price.monthly },
    campaign: null,
    includedMail,
  };
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(value: ApiPlan) {
  act(() =>
    root.render(
      <I18nProvider>
        <PlanResources plan={value} />
      </I18nProvider>,
    ),
  );
  return container.textContent ?? "";
}

describe("PlanResources included mail", () => {
  it("shows the plan's free email like the public pricing page", () => {
    const text = render(plan({ recipients: 3000, recipientsPerMinute: 60, mailboxes: 3, domains: 1 }));
    expect(text).toContain("Free email");
    expect(text).toContain("3,000 sends/mo");
    expect(text).toContain("60 recipients/min");
    expect(text).toContain("3 mailboxes · 1 mail domain");
  });

  it("does not invent a rate for an older catalog", () => {
    const text = render(plan({ recipients: 3000, mailboxes: 3, domains: 1 }));
    expect(text).toContain("3,000 sends/mo");
    expect(text).not.toContain("recipients/min");
  });

  it("shows nothing when the plan includes no mail", () => {
    expect(render(plan(undefined))).not.toContain("Free email");
  });
});

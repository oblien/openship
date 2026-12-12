// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { COMPUTE_PROVIDERS, getCredentialProvider } from "@repo/core";
import { ApiError } from "@/lib/api/client";
import { I18nProvider } from "@/components/i18n-provider";
import { baseDictionary } from "@/i18n";
import { ComputeDestinations } from "@/components/providers/ComputeDestinations";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  inventory: vi.fn(),
  sizes: vi.fn(),
  estimate: vi.fn(),
  change: vi.fn(),
  replace: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: api.replace }) }));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: {
    list: api.list,
    providers: async () => ({
      data: [getCredentialProvider("aws-compute"), getCredentialProvider("azure-compute"), getCredentialProvider("gcp-compute")],
    }),
  },
}));
vi.mock("@/lib/api/compute-destinations", () => ({
  listComputeDestinations: async () => [],
  listComputeMachines: api.inventory,
  listComputeSizes: api.sizes,
  estimateComputeDestination: api.estimate,
  changeComputeDestination: api.change,
}));

it.each(["aws", "azure"] as const)(
  "loads %s inventory and requires explicit submission before creating a VM",
  async (provider) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    const descriptor = COMPUTE_PROVIDERS[provider];
    const region = provider === "aws" ? "eu-west-1" : descriptor.region;
    const credentialId = provider + "-account";
    const machineId = "test-instance";
    const memorySize = provider === "aws" ? "r7i.large" : "Standard_E2s_v5";
    api.list.mockResolvedValue({
      data: [
        {
          id: credentialId,
          name: "Account",
          provider: descriptor.credential,
          status: "active",
          publicFields: {
            roleArn: "arn:aws:iam::111122223333:role/OpenShip",
            ...(provider === "aws" && { defaultRegion: region }),
          },
        },
      ],
    });
    api.inventory.mockResolvedValue({
      machines: [{ id: machineId, name: "App server", region }],
    });
    const exampleSizes =
      provider === "aws"
        ? ["t3.small", "t3.large", "t3a.small"]
        : ["Standard_B2s", "Standard_F2s_v2"];
    api.sizes
      .mockRejectedValueOnce(new Error("Regional catalog temporarily unavailable"))
      .mockResolvedValue([
        ...Array.from({ length: 120 }, (_, index) => ({
          id: exampleSizes[index] ?? "regional-" + index + ".small",
          vcpus: 1,
          memoryGiB: 2,
        })),
        {
          id: memorySize,
          vcpus: 2,
          memoryGiB: 16,
          ...(provider === "aws" && { hourlyPriceUsd: 0.07988 }),
        },
      ]);
    let finishQuote!: (value: unknown) => void;
    api.estimate.mockRejectedValueOnce(new Error("No rate available")).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishQuote = resolve;
        }),
    );
    api.change.mockResolvedValue({ id: "created", provider, credentialId });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <I18nProvider>
            <ComputeDestinations initialProvider={provider} />
          </I18nProvider>,
        ),
      );
      expect(api.inventory).toHaveBeenCalledExactlyOnceWith({
        provider,
        credentialId,
        region,
        cursor: undefined,
      });
      const link = host.querySelector<HTMLAnchorElement>('a[href*="machineId="]')!;
      expect(link.querySelector("img")?.getAttribute("src")).toBe(
        "/provider-logos/" + provider + ".svg",
      );
      expect(
        host.querySelector(
          'header button[aria-label="' + baseDictionary.servers.compute.account + '"]',
        ),
      ).toBeTruthy();
      expect(link.pathname).toBe("/servers/new");
      expect(Object.fromEntries(new URL(link.href).searchParams)).toEqual({
        provider,
        credentialId,
        machineId,
        region,
      });
      const create = [...host.querySelectorAll("label")].find(
        (label) => label.textContent === baseDictionary.servers.compute.inventory.create,
      )!;
      await act(async () => create.querySelector("input")!.click());
      const field = [...host.querySelectorAll("label")]
        .find((label) => label.textContent === baseDictionary.servers.compute.name)!
        .querySelector("input")!;
      expect(api.change).not.toHaveBeenCalled();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          "New VM",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const connect = [...host.querySelectorAll("label")]
        .find((label) => label.textContent === baseDictionary.servers.providerPicker.connect)!
        .querySelector("input")!;
      await act(async () => connect.click());
      expect(host.querySelector('a[href*="machineId="]')).toBeTruthy();
      await act(async () => create.querySelector("input")!.click());
      expect(field.isConnected && field.value).toBe("New VM");
      const form = field.form!;
      const rail = host.querySelector("aside")!;
      const next = () => rail.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(next().form).toBe(form);
      expect(rail.textContent).toContain("New VM");
      expect(rail.textContent).not.toContain(baseDictionary.servers.compute.chooseProvider);
      expect(form.querySelector('button[type="submit"]')).toBeNull();
      await act(async () => next().click());
      expect(api.sizes).toHaveBeenCalledExactlyOnceWith({
        provider,
        region,
        credentialId,
      });
      expect(form.textContent).toContain("Regional catalog temporarily unavailable");
      expect(form.querySelector('input[type="radio"][value="' + descriptor.size + '"]')).toBeNull();
      expect(next().disabled).toBe(true);
      const retry = form.querySelector<HTMLButtonElement>(
        'button[aria-label="' + baseDictionary.servers.networks.retry + '"]',
      )!;
      await act(async () => retry.click());
      const picker = form.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
      expect(form.querySelector('input[type="search"]')).toBeNull();
      const openPicker = async () => {
        await act(async () => picker.click());
        return document.querySelector<HTMLElement>('[role="dialog"]')!;
      };
      let dialog = await openPicker();
      expect(dialog.querySelectorAll('input[type="radio"]')).toHaveLength(122);
      expect(form.contains(dialog)).toBe(false);
      const rowFor = (id: string) =>
        dialog.querySelector('input[value="' + id + '"]')!.closest("label")!;
      if (provider === "aws") {
        expect(dialog.textContent).toContain("USD/hr");
        expect(dialog.textContent).toContain("USD/mo");
        expect(rowFor(memorySize).textContent).toContain("$57.51");
        expect(rowFor(memorySize).textContent).toContain("$0.07988");
        expect(rowFor(exampleSizes[0]).textContent).toContain("—");
        for (const id of exampleSizes) {
          expect(rowFor(id).querySelector("use")?.getAttribute("href")).toBe(
            "/provider-logos/aws-ec2-families.svg#" + id.split(".")[0],
          );
        }
        expect(rowFor(memorySize).querySelector("use")).toBeNull();
        expect(rowFor(memorySize).textContent).toContain("r7i");
      } else {
        expect(dialog.textContent).not.toContain("USD/hr");
        expect(rowFor(exampleSizes[0]).querySelector('[data-icon="gauge"]')).toBeTruthy();
        expect(rowFor(exampleSizes[1]).querySelector('[data-icon="cpu"]')).toBeTruthy();
      }
      const filter = dialog.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
      await act(async () => filter.click());
      const memory = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
        (option) =>
          option.textContent?.includes(baseDictionary.servers.compute.sizeWorkloads.memory),
      )!;
      await act(async () => memory.click());
      expect(dialog.querySelectorAll('input[type="radio"]')).toHaveLength(2);
      const selectMemory = async () => {
        await act(async () =>
          dialog
            .querySelector<HTMLInputElement>('input[type="radio"][value="' + memorySize + '"]')!
            .click(),
        );
        expect(dialog.querySelector("footer")?.textContent).toContain(memorySize);
      };
      await selectMemory();
      await act(async () =>
        dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(picker.textContent).not.toContain(memorySize);
      dialog = await openPicker();
      const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          search,
          memorySize,
        );
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(dialog.querySelectorAll('input[type="radio"]')).toHaveLength(2);
      await selectMemory();
      const apply = [...dialog.querySelectorAll("button")].find(
        (button) => button.textContent === baseDictionary.servers.compute.chooseSize,
      )!;
      await act(async () => apply.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(picker.textContent).toContain(memorySize);
      expect(picker.textContent).toContain("2 vCPU");
      expect(picker.textContent).toContain("16 GiB");
      if (provider === "aws") {
        expect(picker.textContent).toContain("$0.07988/hr");
        expect(picker.textContent).toContain("$57.51/mo");
      }
      const expectSelectedArtwork = (scope: Element) => {
        if (provider === "aws")
          expect(scope.querySelector('[aria-hidden="true"][dir="ltr"]')?.textContent).toBe("r7i");
        else expect(scope.querySelector('[data-icon="memory"]')).toBeTruthy();
      };
      expectSelectedArtwork(picker);
      expect(api.estimate).not.toHaveBeenCalled();
      await act(async () => form.requestSubmit());
      expect(rail.querySelector('li[aria-current="step"]')?.textContent).toContain(
        baseDictionary.servers.networks.stepReview,
      );
      expect(form.textContent).toContain(memorySize);
      expectSelectedArtwork(form);
      const priceCopy = baseDictionary.servers.compute.pricing;
      expect(api.estimate).toHaveBeenCalledExactlyOnceWith({
        provider,
        credentialId,
        region,
        size: memorySize,
        diskGiB: 50,
      });
      expect(form.textContent).toContain(priceCopy.unavailable);
      const pricePanel = form.querySelector('section[aria-label="' + priceCopy.title + '"]')!;
      await act(async () => pricePanel.querySelector("button")!.click());
      expect(pricePanel.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe(
        priceCopy.loading,
      );
      expect(pricePanel.textContent).not.toContain(priceCopy.loading);
      expect(next().disabled).toBe(true);
      await act(async () => form.requestSubmit());
      expect(api.change).not.toHaveBeenCalled();
      await act(async () =>
        finishQuote({ currency: "USD", computeHourly: 0.1, diskMonthly: 4, ipv4Hourly: 0.005 }),
      );
      expect(pricePanel.textContent).toContain("$79.60");
      expect(pricePanel.textContent).toContain("$3.60");
      const back = [...rail.querySelectorAll("button")].find(
        (button) => button.textContent === baseDictionary.settings.common.back,
      )!;
      await act(async () => back.click());
      const diskInput = form.querySelector<HTMLInputElement>('input[type="number"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          diskInput,
          "64",
        );
        diskInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      api.estimate.mockResolvedValueOnce({
        currency: "USD",
        computeHourly: 0.1,
        diskMonthly: 5.12,
        ipv4Hourly: 0.005,
      });
      await act(async () => form.requestSubmit());
      expect(api.estimate).toHaveBeenLastCalledWith({
        provider,
        credentialId,
        region,
        size: memorySize,
        diskGiB: 64,
      });
      expect(form.textContent).toContain("$80.72");
      expect(form.textContent).not.toContain("$79.60");
      expect(api.change).not.toHaveBeenCalled();
      if (provider === "aws") {
        api.change.mockRejectedValueOnce(
          new ApiError(403, "Forbidden", {
            code: "COMPUTE_ZONE_ACCESS",
            message: "Role lacks placement permission.",
          }),
        );
        await act(async () => form.requestSubmit());
        expect(form.querySelector('[role="alert"]')?.textContent).toContain("placement permission");
        expect(form.querySelector("pre")).toBeNull();
        const recoveryLink = () => form.querySelector('a[target="_blank"]');
        const accountHref = "/settings?tab=connections&provider=aws&account=" + credentialId;
        expect(recoveryLink()?.getAttribute("href")).toBe(accountHref + "&view=repair");
        expect(recoveryLink()?.textContent).toContain(
          baseDictionary.servers.compute.setup.repairPermissions,
        );
        api.change.mockRejectedValueOnce(
          new ApiError(403, "Forbidden", { code: "COMPUTE_AUTH", message: "Credentials expired." }),
        );
        await act(async () => form.requestSubmit());
        expect(recoveryLink()?.getAttribute("href")).toBe(accountHref);
        expect(recoveryLink()?.textContent).toContain(
          baseDictionary.actions.completion.manageConnection,
        );
        expect(api.replace).not.toHaveBeenCalled();
      }
      await act(async () => form.requestSubmit());
      expect(api.replace).toHaveBeenCalledWith(
        `/providers/${provider}/compute?resource=created&credentialId=${credentialId}`,
      );
      expect(api.change).toHaveBeenCalledTimes(provider === "aws" ? 3 : 1);
      if (provider === "aws")
        expect(new Set(api.change.mock.calls.map(([, input]) => input.requestId)).size).toBe(1);
      expect(api.change).toHaveBeenLastCalledWith(
        "createComputeDestination",
        expect.objectContaining({
          credentialId,
          name: "New VM",
          size: memorySize,
          diskGiB: 64,
          region,
        }),
      );
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);

it.each(["empty", "more pages", "read error"] as const)(
  "selects the initial AWS flow for %s inventory and honors a manual choice",
  async (scenario) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    api.list.mockResolvedValue({
      data: [{ id: "account", name: "Test account", provider: "aws-compute", status: "active" }],
    });
    if (scenario === "read error") api.inventory.mockRejectedValue(new Error("Read denied"));
    else
      api.inventory.mockResolvedValue({
        machines: [],
        nextCursor: scenario === "more pages" ? "next" : undefined,
      });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <I18nProvider>
            <ComputeDestinations initialProvider="aws" />
          </I18nProvider>,
        ),
      );
      const connect = [...host.querySelectorAll("label")]
        .find((el) => el.textContent === baseDictionary.servers.providerPicker.connect)!
        .querySelector("input")!;
      expect(connect.checked).toBe(scenario !== "empty");
      if (scenario === "empty") {
        await act(async () => connect.click());
        expect(connect.checked).toBe(true);
        expect(host.textContent).toContain(baseDictionary.servers.compute.inventory.empty);
        expect(host.textContent).toContain(
          baseDictionary.servers.compute.inventory.tryRegion.replace("{region}", "us-east-1"),
        );
      } else if (scenario === "more pages") {
        expect(host.textContent).toContain(baseDictionary.servers.compute.inventory.emptyPage);
        expect(host.textContent).toContain(baseDictionary.servers.compute.inventory.browsePages);
      } else {
        expect(host.textContent).not.toContain(baseDictionary.servers.compute.inventory.empty);
      }
      expect(api.change).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);

it("reviews Google Cloud's regional size and sends one explicit create request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  const descriptor = COMPUTE_PROVIDERS.gcp;
  api.list.mockResolvedValue({
    data: [
      {
        id: "gcp-account",
        name: "Engineering",
        provider: descriptor.credential,
        status: "active",
        publicFields: { projectId: "my-project" },
      },
    ],
  });
  api.inventory.mockResolvedValue({ machines: [] });
  api.sizes.mockResolvedValue([{ id: descriptor.size, vcpus: 2, memoryGiB: 4 }]);
  api.change.mockResolvedValue({ id: "created", provider: "gcp", credentialId: "gcp-account" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <I18nProvider>
          <ComputeDestinations initialProvider="gcp" />
        </I18nProvider>,
      ),
    );
    const field = [...host.querySelectorAll("label")]
      .find((label) => label.textContent === baseDictionary.servers.compute.name)!
      .querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "GCE web",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const next = () => host.querySelector<HTMLButtonElement>('aside button[type="submit"]')!;
    await act(async () => next().click());
    expect(api.sizes).toHaveBeenCalledExactlyOnceWith({
      provider: "gcp",
      credentialId: "gcp-account",
      region: descriptor.region,
    });
    await act(async () => next().click());
    expect(
      host.querySelector('a[href="' + descriptor.pricingCalculator.url + '"]')?.textContent,
    ).toContain(descriptor.pricingCalculator.label);
    expect(api.estimate).not.toHaveBeenCalled();
    expect(api.change).not.toHaveBeenCalled();
    await act(async () => next().click());
    expect(api.change).toHaveBeenCalledTimes(1);
    expect(api.change).toHaveBeenCalledWith(
      "createComputeDestination",
      expect.objectContaining({
        name: "GCE web",
        credentialId: "gcp-account",
        region: descriptor.region,
        size: descriptor.size,
        diskGiB: 50,
      }),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

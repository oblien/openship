// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { baseDictionary } from "@/i18n";
import { DEFAULT_CONFIG, type RuntimeMode } from "@/context/deployment/types";
import ServerRuntimePicker from "./ServerRuntimePicker";

const labels = baseDictionary.deploy.runtime;
const select = vi.fn();
let root: Root;
let host: HTMLDivElement;

const render = (selected: RuntimeMode) => act(async () => root.render(
  <I18nProvider><ServerRuntimePicker selected={selected} onSelect={select} /></I18nProvider>,
));
const option = (value: RuntimeMode) => host.querySelector<HTMLButtonElement>(`button[value="${value}"]`)!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  select.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("selects and recommends Docker by default without editing the deployment", async () => {
  await render(DEFAULT_CONFIG.runtimeMode);
  expect(option("docker").getAttribute("aria-pressed")).toBe("true");
  expect(option("docker").textContent).toContain(labels.recommended);
  expect(option("bare").textContent).not.toContain(labels.recommended);
  expect(host.textContent).not.toContain(labels.caveat);
  expect(select).not.toHaveBeenCalled();
  await act(async () => option("bare").click());
  expect(select).toHaveBeenCalledWith("bare");
});

it("keeps a Bare choice visible with the isolation warning until the operator switches", async () => {
  await render("bare");
  expect(option("bare").getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain(labels.caveat);
  expect(option("docker").textContent).toContain(labels.recommended);
  expect(select).not.toHaveBeenCalled();
  await act(async () => option("docker").click());
  expect(select).toHaveBeenCalledWith("docker");
});

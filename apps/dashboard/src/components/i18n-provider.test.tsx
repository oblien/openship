// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const loadDictionary = vi.hoisted(() => vi.fn());
vi.mock("@/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/i18n")>()),
  loadDictionary,
}));

import { baseDictionary, LOCALE_COOKIE, type Dictionary, type Locale } from "@/i18n";
import { I18nProvider, useI18n } from "./i18n-provider";

const dictionary = (locale: string): Dictionary => ({ ...baseDictionary, brand: `name:${locale}` });

let root: Root;
let container: HTMLDivElement;
let setLocale: (locale: Locale) => void;

function Probe() {
  const i18n = useI18n();
  setLocale = i18n.setLocale;
  return <p>{i18n.t.brand}</p>;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  loadDictionary.mockReset().mockImplementation(async (locale: string) => dictionary(locale));
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.cookie = `${LOCALE_COOKIE}=;path=/;max-age=0`;
  localStorage.clear();
  vi.unstubAllGlobals();
});

const render = (initialLocale: Locale, initialDictionary?: Dictionary) =>
  act(async () =>
    root.render(
      <I18nProvider initialLocale={initialLocale} initialDictionary={initialDictionary}>
        <Probe />
      </I18nProvider>,
    ),
  );

it("does not download the dictionary the server already sent", async () => {
  await render("fr", dictionary("fr"));
  expect(container.textContent).toBe("name:fr");
  expect(loadDictionary).not.toHaveBeenCalled();
});

it("loads a dictionary once per switch, including back to the first locale", async () => {
  await render("fr", dictionary("fr"));
  for (const locale of ["ja", "fr"] as const) {
    await act(async () => setLocale(locale));
    expect(container.textContent).toBe(`name:${locale}`);
  }
  expect(loadDictionary.mock.calls).toEqual([["ja"], ["fr"]]);
});

it("keeps the shown locale when a switch is undone before it loads", async () => {
  let land!: (value: Dictionary) => void;
  loadDictionary.mockReturnValueOnce(new Promise((resolve) => (land = resolve)));
  await render("fr", dictionary("fr"));
  await act(async () => setLocale("ja"));
  await act(async () => setLocale("fr"));
  await act(async () => land(dictionary("ja")));
  expect(container.textContent).toBe("name:fr");
});

it("still loads the stored locale when the server could not read it", async () => {
  document.cookie = `${LOCALE_COOKIE}=ja;path=/`;
  await render("en");
  expect(container.textContent).toBe("name:ja");
});

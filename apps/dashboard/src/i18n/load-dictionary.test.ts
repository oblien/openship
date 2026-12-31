import { expect, it, vi } from "vitest";
import { baseDictionary, loadDictionary } from "./index";

vi.mock("./locales/ja/brand.json", () => {
  throw new Error("chunk failed to load");
});

it("merges a locale once and returns the same dictionary afterwards", async () => {
  const french = await loadDictionary("fr");
  expect(french).not.toBe(baseDictionary);
  expect(await loadDictionary("fr")).toBe(french);
  expect(await loadDictionary("en")).toBe(baseDictionary);
});

it("does not keep a dictionary with a namespace that failed to load", async () => {
  const partial = await loadDictionary("ja");
  expect(partial.brand).toBe(baseDictionary.brand);
  expect(await loadDictionary("ja")).not.toBe(partial);
});

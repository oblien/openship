import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { allowsBrowserCapture, OfficialSiteCapture } from "../src/components/official-site-capture";

test("static website mirrors get no server-rendered capture script or preload", () => {
  expect(renderToStaticMarkup(createElement(OfficialSiteCapture))).toBe("");
});

test("production capture requires an exact official HTTPS origin", () => {
  expect(allowsBrowserCapture("https://openship.io")).toBe(true);
  expect(allowsBrowserCapture("https://www.openship.io")).toBe(true);
  for (const origin of [
    "",
    "http://localhost:3009",
    "http://openship.io",
    "https://openship.io:9000",
    "https://openship.io.example.org",
    "https://app.openship.io",
    "https://self-hosted.example.org",
  ]) {
    expect(allowsBrowserCapture(origin)).toBe(false);
  }
});

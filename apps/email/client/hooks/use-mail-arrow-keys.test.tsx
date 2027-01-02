import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useMailArrowKeys } from "./use-mail-arrow-keys";

const move = mock((_direction: "up" | "down", _behavior: ScrollBehavior) => {});
let browser: Window;
let root: Root;
const globals = new Map<string, PropertyDescriptor | undefined>();

function Inbox({ enabled }: { enabled: boolean }) {
  useMailArrowKeys(move, enabled);
  return (
    <main>
      <input />
      <textarea />
      <select />
      <div contentEditable suppressContentEditableWarning>
        <p />
      </div>
      <div role="textbox" tabIndex={0} />
      <div role="dialog">
        <button>Discard</button>
      </div>
    </main>
  );
}

beforeEach(async () => {
  browser = new Window();
  for (const [key, value] of Object.entries({
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  move.mockClear();
  await act(async () => root.render(<Inbox enabled />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  await browser.happyDOM.close();
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  globals.clear();
});

function press(target: Element, key: string, repeat = false) {
  return target.dispatchEvent(
    new browser.KeyboardEvent("keydown", {
      key,
      code: key,
      repeat,
      cancelable: true,
      bubbles: true,
      composed: true,
    }) as unknown as KeyboardEvent,
  );
}

it("leaves pressed and held arrows to editors and dialog controls without moving the inbox", () => {
  for (const selector of [
    "input",
    "textarea",
    "select",
    "[contenteditable] p",
    '[role="textbox"]',
    "button",
  ]) {
    const target = document.querySelector(selector)!;
    for (const key of ["ArrowUp", "ArrowDown"]) {
      expect(press(target, key)).toBe(true);
      expect(press(target, key, true)).toBe(true);
    }
  }
  expect(move).not.toHaveBeenCalled();
});

it("does not take a held arrow retargeted from a shadow editor to its host", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const shadowRoot = host.attachShadow({ mode: "open" });
  const editor = shadowRoot.appendChild(document.createElement("div"));
  editor.contentEditable = "true";
  expect(press(editor, "ArrowDown", true)).toBe(true);
  expect(move).not.toHaveBeenCalled();
});

it("moves once per press and rate-limits held arrows without throttling the next single press", () => {
  const now = spyOn(Date, "now").mockReturnValue(1000);
  try {
    expect(press(document.body, "ArrowDown")).toBe(false);
    now.mockReturnValue(1300);
    expect(press(document.body, "ArrowDown", true)).toBe(false);
    now.mockReturnValue(1310);
    expect(press(document.body, "ArrowDown", true)).toBe(false);
    now.mockReturnValue(1400);
    expect(press(document.body, "ArrowUp", true)).toBe(false);
    expect(press(document.body, "ArrowUp")).toBe(false);
    expect(move.mock.calls).toEqual([
      ["down", "smooth"],
      ["down", "auto"],
      ["up", "auto"],
      ["up", "smooth"],
    ]);
  } finally {
    now.mockRestore();
  }
});

it("respects already-handled keys and leaves arrows alone while the command palette is open", async () => {
  const target = document.querySelector("main")!;
  target.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
  expect(press(target, "ArrowDown", true)).toBe(false);
  const modified = new browser.KeyboardEvent("keydown", {
    key: "ArrowDown",
    code: "ArrowDown",
    repeat: true,
    altKey: true,
    bubbles: true,
    cancelable: true,
  });
  expect(target.dispatchEvent(modified as unknown as KeyboardEvent)).toBe(true);
  await act(async () => root.render(<Inbox enabled={false} />));
  expect(press(target, "ArrowDown", true)).toBe(true);
  expect(move).not.toHaveBeenCalled();
});

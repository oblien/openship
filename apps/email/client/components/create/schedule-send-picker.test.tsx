import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  mock,
  setSystemTime,
} from "bun:test";
import { act, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

let browser: Window;
let root: Root;
let container: HTMLElement;
let ScheduleSendPicker: typeof import("./schedule-send-picker").ScheduleSendPicker;
let canSendWithSchedule: typeof import("./schedule-send-picker").canSendWithSchedule;

// Other client tests may already have loaded Radix with no DOM, in which case
// its isomorphic layout effect is a no-op. Exercise the browser hook here
// so real popovers mount their content in the fixture, then restore it.
let previousLayoutEffect: typeof useLayoutEffect;
beforeAll(async () => {
  previousLayoutEffect = (await import("@radix-ui/react-use-layout-effect")).useLayoutEffect;
  mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
});
afterAll(() => {
  mock.module("@radix-ui/react-use-layout-effect", () => ({
    useLayoutEffect: previousLayoutEffect,
  }));
});

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
const today = (hours: number, minutes = 0, seconds = 0) =>
  new Date(2027, 0, 2, hours, minutes, seconds);

beforeEach(async () => {
  setSystemTime(today(12, 30, 20));
  browser = new Window({ width: 1024, height: 768 });
  for (const [key, value] of Object.entries({
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    localStorage: browser.localStorage,
    HTMLElement: browser.HTMLElement,
    HTMLInputElement: browser.HTMLInputElement,
    Element: browser.Element,
    Node: browser.Node,
    NodeFilter: browser.NodeFilter,
    Event: browser.Event,
    KeyboardEvent: browser.KeyboardEvent,
    PointerEvent: browser.PointerEvent,
    CustomEvent: browser.CustomEvent,
    MutationObserver: browser.MutationObserver,
    ResizeObserver: browser.ResizeObserver,
    getComputedStyle: browser.getComputedStyle.bind(browser),
    requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
    cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  ({ ScheduleSendPicker, canSendWithSchedule } = await import("./schedule-send-picker"));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  await browser.happyDOM.close();
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedGlobals.clear();
  setSystemTime();
});

// Match the composer's controlled schedule and validity state. The send button
// deliberately has no network behavior; it exposes whether the picker permits sending.
function ComposerActions({ initial }: { initial?: string }) {
  const [scheduledAt, setScheduledAt] = useState(initial);
  const [isScheduleValid, setIsScheduleValid] = useState(true);
  const [sent, setSent] = useState(0);
  return (
    <>
      <button
        disabled={!isScheduleValid}
        onClick={() => {
          if (canSendWithSchedule(scheduledAt, isScheduleValid)) setSent((count) => count + 1);
        }}
      >
        Send
      </button>
      <ScheduleSendPicker
        value={scheduledAt}
        onChange={setScheduledAt}
        onValidityChange={setIsScheduleValid}
      />
      <output data-testid="schedule">{scheduledAt ?? ""}</output>
      <output data-testid="sent">{sent}</output>
    </>
  );
}

async function render(initial?: string) {
  await act(async () => root.render(<ComposerActions initial={initial} />));
}

function button(label: string) {
  const element = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!element) throw new Error(`Missing button: ${label}`);
  return element;
}

function scheduledAt() {
  return container.querySelector("output")?.textContent ?? "";
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
}

async function validateSelectedTime() {
  const timeTrigger = container.querySelectorAll<HTMLButtonElement>(
    'button[aria-haspopup="dialog"]',
  )[1];
  if (!timeTrigger) throw new Error("Missing time picker trigger");
  await click(timeTrigger);
  expect(document.querySelector('input[type="time"]')).not.toBeNull();
  await click(timeTrigger);
}

it("unblocks ordinary sending when an invalid schedule is cancelled", async () => {
  await render(today(9).toISOString());
  await validateSelectedTime();
  expect(button("Send").disabled).toBe(true);

  await click(button("Cancel"));
  expect(scheduledAt()).toBe("");
  expect(button("Send").disabled).toBe(false);
});

it("unblocks ordinary sending when the selected date is cleared", async () => {
  await render(today(9).toISOString());
  await validateSelectedTime();
  expect(button("Send").disabled).toBe(true);

  const dateTrigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
  if (!dateTrigger) throw new Error("Missing date picker trigger");
  await click(dateTrigger);
  const selectedDay = document.querySelector<HTMLButtonElement>('button[aria-selected="true"]');
  if (!selectedDay) throw new Error("Missing selected date");
  await click(selectedDay);
  expect(scheduledAt()).toBe("");
  expect(button("Send").disabled).toBe(false);
});

it("keeps a valid future schedule and allows sending", async () => {
  const future = today(13, 15).toISOString();
  await render(future);
  await validateSelectedTime();
  expect(scheduledAt()).toBe(future);
  expect(button("Send").disabled).toBe(false);
});

it("does not enable sending while the edited schedule is in the past", async () => {
  const tomorrow = new Date(2027, 0, 3, 9, 15);
  await render(tomorrow.toISOString());
  const dateTrigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
  if (!dateTrigger) throw new Error("Missing date picker trigger");
  await click(dateTrigger);
  const todayButton = Array.from(
    document.querySelectorAll<HTMLButtonElement>('button[name="day"]:not(.day-outside)'),
  ).find((day) => day.textContent === "2");
  if (!todayButton) throw new Error("Missing today button");
  await click(todayButton);
  expect(scheduledAt()).toBe(today(9, 15).toISOString());
  expect(button("Send").disabled).toBe(true);
  const tomorrowButton = Array.from(
    document.querySelectorAll<HTMLButtonElement>('button[name="day"]:not(.day-outside)'),
  ).find((day) => day.textContent === "3");
  if (!tomorrowButton) throw new Error("Missing tomorrow button");
  await click(tomorrowButton);
  expect(scheduledAt()).toBe(tomorrow.toISOString());
  expect(button("Send").disabled).toBe(false);
});

it("starts a new Send later selection at a future minute", async () => {
  setSystemTime(today(23, 59, 20));
  await render();
  await click(button("Send later"));
  expect(scheduledAt()).toBe(new Date(2027, 0, 3, 0, 0).toISOString());
  expect(button("Send").disabled).toBe(false);
  await click(button("Cancel"));
  expect(scheduledAt()).toBe("");
  expect(button("Send").disabled).toBe(false);
});

it("rechecks a scheduled time that expires while the composer is open", async () => {
  const future = today(12, 31);
  await render(future.toISOString());
  expect(button("Send").disabled).toBe(false);
  setSystemTime(future);
  await click(button("Send"));
  expect(container.querySelector('[data-testid="sent"]')?.textContent).toBe("0");
  await click(button("Cancel"));
  await click(button("Send"));
  expect(container.querySelector('[data-testid="sent"]')?.textContent).toBe("1");
});

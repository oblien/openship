// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createChannel: vi.fn(),
  updateChannel: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock("@/lib/api/notifications", () => ({
  notificationsApi: {
    createChannel: mocks.createChannel,
    updateChannel: mocks.updateChannel,
  },
}));

vi.mock("@/lib/api/system", () => ({
  systemApi: { getEmailSettings: vi.fn().mockResolvedValue({ deliverable: true }) },
}));

vi.mock("@/lib/api/client", () => ({
  getApiErrorMessage: (error: unknown) => String(error),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}));

vi.mock("@/components/ui/CustomSelect", () => ({
  CustomSelect: (props: {
    value: string;
    onChange: (value: string) => void;
    options: { value: string }[];
    "aria-label"?: string;
  }) => (
    <select
      aria-label={props["aria-label"]}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    >
      {props.options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.value}
        </option>
      ))}
    </select>
  ),
}));

import { I18nProvider } from "@/components/i18n-provider";
import type { NotificationChannel } from "@/lib/api/notifications";
import { NotificationChannelForm } from "./NotificationChannelForm";

const TOPIC_PLACEHOLDER = "Optional: forum topic ID (e.g. 42)";

let container: HTMLDivElement;
let root: Root;

function telegramChannel(config: Record<string, unknown>): NotificationChannel {
  return {
    id: "ch-telegram",
    kind: "telegram",
    label: "Ops alerts",
    config: { botTokenConfigured: true, botId: "123456", ...config },
  } as unknown as NotificationChannel;
}

async function render(channel?: NotificationChannel) {
  await act(async () => {
    root.render(
      <I18nProvider>
        <NotificationChannelForm channel={channel} onSaved={() => {}} onCancel={() => {}} />
      </I18nProvider>,
    );
  });
}

function setValue(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto =
    element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  element.dispatchEvent(
    new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
  );
}

function input(placeholder: string) {
  const el = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`);
  if (!el) throw new Error(`No input with placeholder "${placeholder}"`);
  return el;
}

async function type(placeholder: string, value: string) {
  await act(async () => setValue(input(placeholder), value));
}

async function clickButton(text: string) {
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === text,
  );
  if (!button) throw new Error(`No button "${text}"`);
  await act(async () => {
    button.click();
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.createChannel.mockReset();
  mocks.updateChannel.mockReset();
  mocks.showToast.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("NotificationChannelForm Telegram topic ID", () => {
  it("sends the topic ID when creating a Telegram channel", async () => {
    const created = telegramChannel({ chatId: "-1001234567890", messageThreadId: "42" });
    mocks.createChannel.mockResolvedValue({ channel: created });
    await render();

    await act(async () => setValue(container.querySelector("select")!, "telegram"));
    await type("Label (e.g. On-call email)", "Ops alerts");
    await type("Bot token from @BotFather", "123456:ABCDEFGHIJKLMNOPQRSTuvwx");
    await type("Chat ID (e.g. -1001234567890)", "-1001234567890");
    await type(TOPIC_PLACEHOLDER, " 42 ");
    await clickButton("Add channel");

    expect(mocks.createChannel).toHaveBeenCalledWith({
      kind: "telegram",
      label: "Ops alerts",
      config: {
        botToken: "123456:ABCDEFGHIJKLMNOPQRSTuvwx",
        chatId: "-1001234567890",
        messageThreadId: "42",
      },
    });
  });

  it("sends only a changed topic ID when editing, keeping the stored bot token", async () => {
    const channel = telegramChannel({ chatId: "-1001234567890", messageThreadId: null });
    mocks.updateChannel.mockResolvedValue({ channel });
    await render(channel);

    expect(input(TOPIC_PLACEHOLDER).value).toBe("");
    await type(TOPIC_PLACEHOLDER, "7");
    await clickButton("Save");

    expect(mocks.updateChannel).toHaveBeenCalledWith("ch-telegram", {
      label: "Ops alerts",
      config: { chatId: "-1001234567890", messageThreadId: "7" },
    });
  });

  it("clears the topic ID when the field is emptied", async () => {
    const channel = telegramChannel({ chatId: "-1001234567890", messageThreadId: "42" });
    mocks.updateChannel.mockResolvedValue({ channel });
    await render(channel);

    expect(input(TOPIC_PLACEHOLDER).value).toBe("42");
    await type(TOPIC_PLACEHOLDER, "");
    await clickButton("Save");

    expect(mocks.updateChannel).toHaveBeenCalledWith("ch-telegram", {
      label: "Ops alerts",
      config: { chatId: "-1001234567890" },
    });
  });

  it("leaves the config untouched when nothing Telegram-specific changed", async () => {
    const channel = telegramChannel({ chatId: "-1001234567890", messageThreadId: "42" });
    mocks.updateChannel.mockResolvedValue({ channel });
    await render(channel);

    await clickButton("Save");

    expect(mocks.updateChannel).toHaveBeenCalledWith("ch-telegram", { label: "Ops alerts" });
  });
});

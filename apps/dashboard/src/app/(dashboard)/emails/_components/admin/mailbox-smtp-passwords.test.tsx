// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { MailboxSmtpSettingsPanel, SendingSmtpSettings } from "./mailbox-smtp-passwords";

const api = vi.hoisted(() => ({ mailboxes: vi.fn(), list: vi.fn(), generate: vi.fn(), revoke: vi.fn() }));
vi.mock("@/lib/api/managed-mail", async original => ({ ...await original<object>(), mailboxSmtpApi: api }));
vi.mock("@/lib/api", async original => ({ ...await original<object>(), mailAdminApi: { mailboxes: { list: api.mailboxes } } }));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/context/CloudResourceContext", () => ({ useCloudResourceKey: () => "test" }));

it("reveals a device password only on request and clears it when switching mailboxes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const email = "alex@example.test";
  const settings = { host: "smtp.oblien.com", port: 587, username: "workspace-slug", from: email, security: "STARTTLS required" };
  api.list.mockResolvedValue({ passwords: [], settings, unavailable: null });
  api.generate.mockResolvedValue({ settings, secret: "one-time-device-secret" });
  const render = (address: string) => act(async () => root.render(<I18nProvider>
    <MailboxSmtpSettingsPanel serverId="managed-mail-test" email={address} />
  </I18nProvider>));
  try {
    await render(email);
    for (const value of Object.values(settings)) expect(host.textContent).toContain(String(value));
    expect(api.generate).not.toHaveBeenCalled();
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Generate SMTP password")!.click());
    const input = host.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Outlook on Mac");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(api.generate).toHaveBeenCalledExactlyOnceWith("managed-mail-test", email, "Outlook on Mac");
    for (const value of Object.values(settings)) expect(host.textContent).toContain(String(value));
    expect(host.textContent).not.toContain("one-time-device-secret");
    expect(host.querySelector('button[aria-label*="opy"]')).toBeTruthy();
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-pressed]")!.click());
    expect(host.textContent).toContain("one-time-device-secret");
    api.list.mockResolvedValue({ passwords: [], settings, mailboxLogin: { ...settings, host: "mx.example.test", username: "sam@example.test" }, unavailable: "mail-server" });
    await render("sam@example.test");
    expect(host.textContent).not.toContain("one-time-device-secret");
    expect(host.querySelector("details")).toBeNull();
    expect(host.textContent).toContain("Use the password you use to sign in to this mailbox.");
    expect(host.textContent).toContain("mx.example.test");
    expect(host.textContent).not.toContain("smtp.oblien.com");
    expect(host.textContent).not.toContain("Generate SMTP password");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps SMTP visible without a mailbox and loads scoped settings on first expansion", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const email = "alex@example.test";
  const server = "managed-mail-test";
  api.mailboxes.mockResolvedValue({ mailboxes: [{ username: email, isPlatform: false }] });
  api.list.mockResolvedValue({ passwords: [], settings: { host: "smtp.example.test", port: 587, security: "STARTTLS required", username: email, from: email }, unavailable: null });
  const render = (serverId?: string, domains: string[] = []) => act(async () => root.render(<I18nProvider>
    <SendingSmtpSettings serverId={serverId} domains={domains} loading={false} />
  </I18nProvider>));
  try {
    await render(server, ["example.test"]);
    const section = host.querySelector("details")!;
    expect(section.querySelector("summary")?.textContent).toBe("SMTP");
    expect(section.open).toBe(false);
    expect(api.mailboxes).not.toHaveBeenCalled();
    expect(api.list).not.toHaveBeenCalled();
    await act(async () => {
      section.open = true;
      section.dispatchEvent(new Event("toggle"));
    });
    expect(api.mailboxes).toHaveBeenCalledExactlyOnceWith(server, "example.test");
    expect(api.list).toHaveBeenCalledExactlyOnceWith(server, email);
    expect(host.textContent).toContain("smtp.example.test");
    expect(api.generate).not.toHaveBeenCalled();
    await render();
    expect(host.querySelector("summary")?.textContent).toBe("SMTP");
    expect(host.textContent).toContain("Add a hosted mailbox");
    expect(host.textContent).not.toContain(email);
    expect(api.list).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

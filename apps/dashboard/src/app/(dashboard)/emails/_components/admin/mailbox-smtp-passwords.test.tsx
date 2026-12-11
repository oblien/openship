// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { MailboxPasswordSettings } from "./mailbox-smtp-passwords";

const api = vi.hoisted(() => ({ list: vi.fn(), generate: vi.fn(), revoke: vi.fn() }));
vi.mock("@/lib/api/managed-mail", async original => ({ ...await original<object>(), mailboxSmtpApi: api }));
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
    <MailboxPasswordSettings serverId="managed-mail-test" email={address} />
  </I18nProvider>));
  try {
    await render(email);
    await act(async () => host.querySelector("button")!.click());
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
    expect(host.querySelector("summary")?.textContent).toBe("Set up mail app");
    expect(host.textContent).toContain("mx.example.test");
    expect(host.textContent).not.toContain("smtp.oblien.com");
    expect(host.textContent).not.toContain("Generate SMTP password");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

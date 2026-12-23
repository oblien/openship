import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  smtp: vi.fn(),
  relay: vi.fn(),
  target: "local",
  env: {
    PORT: 4051,
    OPENSHIP_SYSTEM_MAIL_API_KEY: undefined as string | undefined,
    CLOUD_MODE: true,
    OBLIEN_CLIENT_ID: "fixture-owner",
    OBLIEN_CLIENT_SECRET: "fixture-secret",
    OBLIEN_API_URL: "https://mail.example.test/v2",
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: 587,
    SMTP_USER: "sender",
    SMTP_PASS: "test-password",
    SMTP_FROM: "Local Sender <sender@example.test>",
  },
}));
vi.mock("@repo/core", async (original) => ({
  ...(await original<typeof import("@repo/core")>()),
  get runtimeTargetId() {
    return h.target;
  },
}));
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: h.smtp }) } }));
vi.mock("@repo/db", () => ({
  repos: { mailServer: { list: async () => [] }, instanceSettings: { get: async () => null } },
}));
vi.mock("@repo/platform/engine/config/env", () => ({ env: h.env }));
vi.mock("@repo/platform/engine/lib/cloud/client", () => ({ cloudClient: h.relay }));
vi.mock("@repo/platform/engine/lib/encryption", () => ({ decrypt: vi.fn() }));

const message = { to: "customer@example.test", subject: "Welcome", html: "<p>Welcome</p>" };

beforeEach(() => {
  vi.resetModules();
  h.target = "local";
  h.env.CLOUD_MODE = true;
  h.env.OPENSHIP_SYSTEM_MAIL_API_KEY = undefined;
  h.env.OBLIEN_CLIENT_SECRET = "fixture-secret";
  h.smtp.mockReset();
  h.relay.mockReset();
});
afterEach(() => vi.restoreAllMocks());

it("submits welcomes and no-reply mail through the configured plan with a stable retry key", async () => {
  h.env.OPENSHIP_SYSTEM_MAIL_API_KEY = "fixture-domain-key";
  const submit = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ id: "receipt", state: "accepted", reason: null }, { status: 202 }),
  );
  const { sendMail } = await import("@repo/platform/engine/lib/mail");
  const welcome = { ...message, sender: "support" as const, replyTo: "support@openship.io", messageId: "<welcome>" };
  await expect(sendMail(welcome)).resolves.toBe(true);
  await sendMail(welcome);
  await sendMail({ ...message, fromName: "OpenShip Billing", messageId: "<invoice>" });
  await sendMail({ ...welcome, messageId: "<manage-reminder>" });
  const [url, options] = submit.mock.calls[0]!;
  expect(url).toBe("http://127.0.0.1:4051/api/mail/send");
  expect(options).toMatchObject({
    method: "POST", redirect: "error",
    headers: { authorization: "Bearer fixture-domain-key", "content-type": "application/json" },
  });
  const [first, retry, invoice, reminder] = submit.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(first).toMatchObject({ from: "support@openship.io", fromName: "OpenShip Support", replyTo: ["support@openship.io"], to: [message.to] });
  expect(first.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
  expect(retry).toEqual(first);
  expect(invoice).toMatchObject({ from: "noreply@openship.io", fromName: "OpenShip Billing" });
  expect(invoice.idempotencyKey).not.toBe(first.idempotencyKey);
  expect(invoice).not.toHaveProperty("replyTo");
  expect(reminder).toMatchObject({
    from: "support@openship.io", fromName: "OpenShip Support", replyTo: ["support@openship.io"],
  });
  expect(reminder.idempotencyKey).not.toBe(first.idempotencyKey);
});

it.each([
  [403, { error: "forbidden" }], [429, {}], [202, {}], [202, { id: "receipt", state: "failed" }],
])("leaves unsuccessful plan submissions retryable without switching transports (HTTP %i)", async (status, response) => {
  h.env.OPENSHIP_SYSTEM_MAIL_API_KEY = "fixture-domain-key";
  const submit = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(response, { status: Number(status) }));
  const { sendMail } = await import("@repo/platform/engine/lib/mail");
  await expect(sendMail(message)).rejects.toThrow("Cloud email submission");
  expect(submit).toHaveBeenCalledOnce();
  expect(h.smtp).not.toHaveBeenCalled();
  expect(h.relay).not.toHaveBeenCalled();
});

it("keeps a failed Cloud submission on the API path even with working SMTP configured", async () => {
  const submit = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("lost response"));
  const { sendMail } = await import("@repo/platform/engine/lib/mail");
  await expect(sendMail({ ...message, cloudOnly: true })).rejects.toThrow();
  expect(submit).toHaveBeenCalledOnce();
  const [url, options] = submit.mock.calls[0]!;
  expect(String(url)).toBe("https://mail.example.test/v2/mail/openship/messages");
  expect(JSON.parse(String(options?.body)).from).toBe("noreply@openship.io");
  expect(h.smtp).not.toHaveBeenCalled();
});

it.each([undefined, "fixture-domain-key"])("reports Cloud mail unavailable when its provider credentials are missing", async (key) => {
  h.env.OPENSHIP_SYSTEM_MAIL_API_KEY = key;
  h.env.OBLIEN_CLIENT_SECRET = "";
  const { canSendMail, sendMail } = await import("@repo/platform/engine/lib/mail");
  expect(await canSendMail()).toBe(false);
  expect(await sendMail(message)).toBe(false);
  expect(h.smtp).not.toHaveBeenCalled();
});

it("keeps the production Cloud target off SMTP and the relay when Cloud mode is misconfigured", async () => {
  h.target = "cloud-saas";
  h.env.CLOUD_MODE = false;
  const submit = vi.spyOn(globalThis, "fetch");
  const { canSendMail, sendMail } = await import("@repo/platform/engine/lib/mail");
  expect(await canSendMail()).toBe(false);
  expect(await sendMail(message)).toBe(false);
  expect(await sendMail({ ...message, preferSource: "cloud", organizationId: "org" })).toBe(false);
  expect(submit).not.toHaveBeenCalled();
  expect(h.smtp).not.toHaveBeenCalled();
  expect(h.relay).not.toHaveBeenCalled();
});

it("uses local SMTP on self-hosted and rejects Cloud-only outbox messages", async () => {
  h.env.CLOUD_MODE = false;
  const { sendMail } = await import("@repo/platform/engine/lib/mail");
  expect(await sendMail(message)).toBe(true);
  expect(h.smtp).toHaveBeenCalledExactlyOnceWith({ ...message, from: h.env.SMTP_FROM });
  await expect(
    sendMail({
      ...message,
      cloudOnly: true,
      preferSource: "cloud",
      organizationId: "org",
    }),
  ).rejects.toThrow("Cloud-only");
  expect(h.relay).not.toHaveBeenCalled();
});

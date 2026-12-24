import { afterAll, afterEach, expect, it, vi } from "vitest";
import { closeDb, repos } from "@repo/db";
import { deliverOrganizationInvitation } from "@repo/platform/engine/lib/organization-lifecycle";
import { reserveAuthEmail } from "@repo/platform/engine/lib/auth-mail-limit";
import { auth } from "@repo/platform/engine/lib/auth";
import { canSendMail, sendMail } from "@repo/platform/engine/lib/mail";

vi.mock("@repo/platform/engine/config/env", async (original) => {
  const actual = await original<typeof import("@repo/platform/engine/config/env")>();
  return {
    ...actual,
    env: {
      ...actual.env,
      CLOUD_MODE: true,
      SMTP_HOST: undefined,
      SMTP_USER: undefined,
      SMTP_PASS: undefined,
      SMTP_FROM: "Ignored SMTP sender <local@example.test>",
      OBLIEN_API_URL: "https://mail.example.test/v2",
      OBLIEN_CLIENT_ID: "fixture-owner",
      OBLIEN_CLIENT_SECRET: "fixture-secret",
    },
  };
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => closeDb());

function provider() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    expect(String(url)).toBe("https://mail.example.test/v2/mail/openship/messages");
    expect(options?.method).toBe("POST");
    const headers = new Headers(options?.headers);
    expect(headers.get("X-Client-ID")).toBe("fixture-owner");
    expect(headers.get("X-Client-Secret")).toBe("fixture-secret");
    expect(headers.has("Authorization")).toBe(false);
    return Response.json(
      { success: true, data: { id: "receipt", state: "queued" } },
      { status: 202 },
    );
  });
}

function authRequest(
  path: string,
  body: object,
  ip = "192.0.2.1",
  origin = "http://localhost:3001",
) {
  return auth.handler(
    new Request(`http://localhost:4000/api/auth${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "x-real-ip": ip,
      },
      body: JSON.stringify(body),
    }),
  );
}

it("resets a Cloud password with the code submitted through the SDK without SMTP", async () => {
  const send = provider();
  const email = "recovery@example.test";
  expect(await canSendMail()).toBe(true);
  const signup = await authRequest("/sign-up/email", {
    email,
    name: "Recovery",
    password: "first-password-1234!",
  });
  expect(signup.status).toBe(200);
  const reset = await authRequest("/email-otp/request-password-reset", { email });
  expect(reset.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(2);
  const [signupRequest, resetRequest] = send.mock.calls.map(([, options]) => options!);
  const key = new Headers(resetRequest!.headers).get("Idempotency-Key");
  expect(key).toBeTruthy();
  expect(key).not.toBe(new Headers(signupRequest!.headers).get("Idempotency-Key"));
  const mail = JSON.parse(String(resetRequest!.body));
  expect(JSON.parse(String(signupRequest!.body)).fromName).toBe("OpenShip Accounts");
  const code = mail.subject.match(/\b\d{6}\b/)?.[0];
  expect(code).toBeTruthy();
  expect(mail).toMatchObject({
    from: "noreply@openship.io",
    fromName: "OpenShip Password Reset",
    to: [email],
    text: expect.stringContaining(code),
    html: expect.stringContaining(code),
  });
  const changed = await authRequest("/email-otp/reset-password", {
    email,
    otp: code,
    password: "replacement-password-1234!",
  });
  expect(changed.status).toBe(200);
}, 30_000);

it("keeps reset responses private when the SDK rejects a password reset", async () => {
  const send = provider();
  const email = "outage@example.test";
  const signup = await authRequest("/sign-up/email", {
    email,
    name: "Outage",
    password: "first-password-1234!",
  });
  expect(signup.status).toBe(200);
  send.mockResolvedValueOnce(
    Response.json({ success: false, error: "provider unavailable" }, { status: 503 }),
  );
  const reset = await authRequest("/email-otp/request-password-reset", { email });
  const unknown = await authRequest("/email-otp/request-password-reset", {
    email: "unknown@example.test",
  });
  expect(reset.status).toBe(200);
  expect(unknown.status).toBe(reset.status);
  expect(await reset.json()).toEqual(await unknown.json());
  expect(send).toHaveBeenCalledTimes(2);
}, 30_000);

it("shares cooldowns within signup and recovery while keeping their budgets and codes independent", async () => {
  const send = provider();
  const email = "limited@example.test";
  const signup = { email, name: "Limited", password: "first-password-1234!" };
  const beforeSignup = await authRequest("/email-otp/request-password-reset", { email });
  expect(await beforeSignup.json()).toEqual({ success: true });
  expect(send).not.toHaveBeenCalled();
  expect((await authRequest("/sign-up/email", signup)).status).toBe(200);
  expect(send).toHaveBeenCalledOnce();
  const verification = JSON.parse(String(send.mock.calls[0]![1]?.body)).subject.match(
    /\b\d{6}\b/,
  )[0];
  expect((await authRequest("/sign-up/email", signup)).status).toBe(200);
  expect((await authRequest("/send-verification-email", { email })).status).toBe(200);
  const suppressed = await authRequest(
    "/email-otp/send-verification-otp",
    {
      email: email.toUpperCase(),
      type: "email-verification",
    },
    "192.0.2.2",
  );
  expect(await suppressed.json()).toEqual({ success: true });
  expect(send).toHaveBeenCalledOnce();
  expect((await authRequest("/email-otp/verify-email", { email, otp: verification })).status).toBe(
    200,
  );

  const resets = await Promise.all([
    authRequest("/email-otp/request-password-reset", { email }, "192.0.2.3"),
    authRequest(
      "/email-otp/send-verification-otp",
      { email, type: "forget-password" },
      "192.0.2.4",
    ),
    authRequest("/forget-password/email-otp", { email }, "192.0.2.5"),
  ]);
  for (const reset of resets) {
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({ success: true });
  }
  expect(send).toHaveBeenCalledTimes(2);
  const otp = JSON.parse(String(send.mock.calls[1]![1]?.body)).subject.match(/\b\d{6}\b/)[0];
  expect(
    (
      await authRequest("/email-otp/reset-password", {
        email,
        otp,
        password: "updated-password-1234!",
      })
    ).status,
  ).toBe(200);
}, 30_000);

it("rejects an untrusted OTP request before looking up the account or reserving email", async () => {
  const send = provider();
  const email = "origin-check@example.test";
  expect(
    (
      await authRequest("/sign-up/email", {
        email,
        name: "Origin",
        password: "first-password-1234!",
      })
    ).status,
  ).toBe(200);
  const ctx = await auth.$context;
  const originalOriginCheck = ctx.skipOriginCheck;
  ctx.skipOriginCheck = false;
  const lookup = vi.spyOn(ctx.internalAdapter, "findUserByEmail");
  const path = "/email-otp/send-verification-otp";
  const reset = { email, type: "forget-password" };
  try {
    const known = await authRequest(path, reset, "192.0.2.6", "https://untrusted.example.test");
    const unknown = await authRequest(
      path,
      { ...reset, email: "unknown@example.test" },
      "192.0.2.6",
      "https://untrusted.example.test",
    );
    expect(known.status).toBe(403);
    expect(unknown.status).toBe(known.status);
    expect(await unknown.json()).toEqual(await known.json());
    expect(lookup).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();

    expect((await authRequest(path, reset)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    ctx.skipOriginCheck = originalOriginCheck;
  }
}, 30_000);

it("uses Better Auth's per-IP OTP limit across different recipient addresses", async () => {
  const { rateLimit } = await auth.$context;
  const previous = rateLimit.enabled;
  rateLimit.enabled = true;
  try {
    const path = "/email-otp/request-password-reset";
    for (let i = 0; i < 5; i++) {
      expect(
        (await authRequest(path, { email: `ip-limit-${i}@example.test` }, "192.0.2.50")).status,
      ).toBe(200);
    }
    const limited = await authRequest(path, { email: "sixth@example.test" }, "192.0.2.50");
    expect(limited.status).toBe(429);
    expect((await authRequest(path, { email: "sixth@example.test" }, "192.0.2.51")).status).toBe(
      200,
    );
  } finally {
    rateLimit.enabled = previous;
  }
});

it("enforces rolling signup limits per address without consuming the recovery slot", async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now");
  const email = "windows@example.test";
  const minute = 60_000;
  for (const offset of [0, 1, 2, 3, 4]) {
    clock.mockReturnValue(start + offset * minute);
    expect(await reserveAuthEmail(email, "signup")).toBe(true);
  }
  clock.mockReturnValue(start + 60 * minute - 1);
  expect(await reserveAuthEmail(email, "signup")).toBe(false);
  expect(await reserveAuthEmail("another@example.test", "signup")).toBe(true);
  for (const offset of [60, 61, 62, 63, 64]) {
    clock.mockReturnValue(start + offset * minute);
    expect(await reserveAuthEmail(email, "signup")).toBe(true);
  }
  clock.mockReturnValue(start + 24 * 60 * minute - 1);
  expect(await reserveAuthEmail(email, "signup")).toBe(false);
  expect(await reserveAuthEmail(email, "recovery")).toBe(true);
  expect(await reserveAuthEmail(email.toUpperCase(), "recovery")).toBe(false);
  clock.mockReturnValue(start + 24 * 60 * minute);
  const concurrent = await Promise.all([
    reserveAuthEmail(email, "signup"),
    reserveAuthEmail(email.toUpperCase(), "signup"),
  ]);
  expect(concurrent.sort()).toEqual([false, true]);
});

it("delivers a Cloud invitation through Oblien without loading instance SMTP settings", async () => {
  const send = provider();
  const settings = vi.spyOn(repos.instanceSettings, "get");
  const createdAt = new Date();
  const organization = { id: "org", name: "Team", slug: "team", createdAt };
  const user = {
    id: "owner",
    name: "Owner",
    email: "owner@example.test",
    emailVerified: true,
    createdAt,
    updatedAt: createdAt,
  };
  const email = "invitee@example.test";
  const id = "invitation";
  const role = "member";
  await deliverOrganizationInvitation({
    id,
    email,
    role,
    organization,
    inviter: {
      id: "membership",
      organizationId: organization.id,
      userId: user.id,
      role: "owner",
      createdAt,
      user,
    },
    invitation: {
      id,
      email,
      role,
      organizationId: organization.id,
      inviterId: user.id,
      createdAt,
      expiresAt: new Date(Date.now() + 3600_000),
      status: "pending",
    },
  });
  expect(settings).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
  expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toMatchObject({
    from: "noreply@openship.io",
    to: [email],
    text: expect.stringContaining(id),
  });
});

it("keeps the outbox identity and payload on retry, including the no-reply sender and reply address", async () => {
  const send = provider().mockRejectedValueOnce(new TypeError("Connection closed"));
  const mail = {
    to: "customer@example.net",
    subject: "Welcome",
    html: "<p>Welcome</p>",
    cloudOnly: true as const,
    replyTo: "replies@example.test",
    messageId: "<customer-record@openship.io>",
    organizationId: "customer-org",
  };
  await expect(sendMail(mail)).rejects.toThrow();
  await expect(sendMail(mail)).resolves.toBe(true);
  const [first, retry] = send.mock.calls.map(([, options]) => options!);
  const key = new Headers(first!.headers).get("Idempotency-Key");
  expect(key).toBeTruthy();
  expect(new Headers(retry!.headers).get("Idempotency-Key")).toBe(key);
  expect(retry!.body).toBe(first!.body);
  expect(JSON.parse(String(retry!.body))).toEqual({
    from: "noreply@openship.io",
    fromName: "OpenShip",
    replyTo: [mail.replyTo],
    to: [mail.to],
    subject: mail.subject,
    html: mail.html,
  });
});

it.each(["unknown", "failed", "suppressed"])(
  "does not report a %s receipt as successful",
  async (state) => {
    provider().mockResolvedValueOnce(
      Response.json({ success: true, data: { id: "receipt", state } }),
    );
    await expect(
      sendMail({ to: "user@example.net", subject: "Verify", html: "<p>Code</p>" }),
    ).rejects.toThrow("Cloud email submission could not be confirmed");
  },
);

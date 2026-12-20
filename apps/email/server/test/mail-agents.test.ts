import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import type { ImapFlow } from "imapflow";
import { db, schema } from "../src/db";
import { mailboxId, type MailboxCredentials } from "../src/mail/identity";
import { mailToolLabels, mailPermissions } from "../src/lib/mail-permissions";
import {
  manageAgent,
  authenticateGrant,
  createGrant,
  listGrants,
  revokeGrant,
} from "../src/mail/grants";
import {
  approveJob,
  cancelJob,
  enqueueSend,
  jobDetails,
  listJobs,
  jobStatus,
  readJob,
  sendingInSent,
  rescheduleJob,
  runOutboxPass,
} from "../src/mail/outbox";
import { mailRouteInternals, prepareMessage, sendInput } from "../src/mail/messages";
import { mcpApp as app, mcpRequest as request, callTool as call } from "./fixtures/mail-mcp";
import { encryptSecret, decryptSecret } from "../src/lib/crypto";
import { saveSession, deleteSession } from "../src/lib/session";
import * as driver from "../src/lib/imap-driver";
import { snooze, unsnooze } from "../src/mail/outbox";
import { purgeExpiredGrants } from "../src/mail/grants";
import { composeRfc822, decodeAttachments } from "../src/lib/smtp";
import { simpleParser } from "mailparser";
import { env } from "../src/env";
import * as imap from "../src/lib/imap";
import { bindHostedSending } from "../src/mail/sending-settings";
import { deliverMailboxMessage } from "../src/lib/outbound";
import { createDraft } from "../src/mail/drafts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const alice: MailboxCredentials = {
  email: "alice@example.test",
  name: "Alice",
  password: "alice-password",
  imapHost: "mail.example.test",
  imapPort: 993,
  smtpHost: "mail.example.test",
  smtpPort: 587,
};
const bob: MailboxCredentials = { ...alice, email: "bob@example.test", password: "bob-password" };
const message = {
  from: alice.email,
  message: { to: ["recipient@example.test"], subject: "Private subject", text: "Private contents" },
};
let send: ReturnType<typeof spyOn<typeof mailRouteInternals, "send">>;
beforeEach(() => {
  db.delete(schema.mailJob).run();
  db.delete(schema.mailGrant).run();
  send = spyOn(mailRouteInternals, "send").mockResolvedValue({ messageId: "<sent@example.test>" });
});
afterEach(() => send.mockRestore());

describe("mailbox authority", () => {
  it("distinguishes backends, survives session changes, and cannot swap encrypted records", () => {
    expect(mailboxId({ ...alice, password: "new-password" })).toBe(mailboxId(alice));
    expect(mailboxId({ ...alice, imapHost: "other.example.test" })).not.toBe(mailboxId(alice));
    const encrypted = encryptSecret("private", `mail:${mailboxId(alice)}`);
    expect(() => decryptSecret(encrypted, `mail:${mailboxId(bob)}`)).toThrow();
  });
  it("binds expiring agent tokens to exactly one mailbox and scope", () => {
    const grant = createGrant(alice, { name: "Reader", scopes: ["mail:read"], expiresInDays: 1 });
    expect(authenticateGrant(grant.token, "mail:read")?.mailbox.email).toBe(alice.email);
    expect(authenticateGrant(grant.token, "mail:send")).toBeNull();
    expect(listGrants(bob)).toHaveLength(0);
    expect(() => revokeGrant(bob, grant.id)).toThrow("not found");
    expect(db.select().from(schema.mailGrant).get()?.tokenHash).not.toContain(grant.token);
    revokeGrant(alice, grant.id);
    expect(authenticateGrant(grant.token)).toBeNull();
    expect(db.select().from(schema.mailGrant).get()?.credentials).toBeNull();
  });
  it("validates recipients and keeps commas in display names inside one address", async () => {
    expect(sendInput.safeParse({ to: [], subject: "x" }).success).toBe(false);
    expect(
      sendInput.safeParse({ to: ["a@example.test"], subject: "x\r\nBcc: attacker@example.test" })
        .success,
    ).toBe(false);
    const input = sendInput.parse({
      to: [{ email: "a@example.test", name: "hidden@example.test, Reader" }],
      subject: "hello",
    });
    const prepared = await prepareMessage(alice, input);
    expect(prepared.message.to).toEqual(['"hidden@example.test, Reader" <a@example.test>']);
    await expect(prepareMessage(alice, { ...input, fromEmail: bob.email })).rejects.toThrow(
      "signed-in mailbox",
    );
  });
  it("revokes child tokens and pending proposals when parent permission expires", () => {
    const parent = createGrant(alice, {
      name: "Consent",
      internal: true,
      scopes: ["mail:read", "mail:send"],
      expiresInDays: 1,
    });
    const child = createGrant(alice, {
      name: "Turn",
      internal: true,
      parentId: parent.id,
      scopes: ["mail:read"],
      expiresInDays: 1,
    });
    expect(() =>
      createGrant(bob, {
        name: "Invalid",
        parentId: parent.id,
        scopes: ["mail:read"],
        expiresInDays: 1,
      }),
    ).toThrow("parent connection");
    const job = enqueueSend(alice, message, undefined, { grantId: parent.id });
    db.update(schema.mailGrant)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(schema.mailGrant.id, parent.id))
      .run();
    purgeExpiredGrants();
    expect(authenticateGrant(child.token)).toBeNull();
    expect(readJob(alice, job.messageId).state).toBe("cancelled");
    expect(
      db.select().from(schema.mailGrant).where(eq(schema.mailGrant.id, child.id)).get()
        ?.credentials,
    ).toBeNull();
  });
});

describe("durable sends and approvals", () => {
  it("tracks a send under its final Sent Message-ID across retries and removes it after dispatch", async () => {
    const requestId = crypto.randomUUID();
    const queued = enqueueSend(alice, message, undefined, { requestId });
    enqueueSend(alice, message, undefined, { requestId });
    enqueueSend(alice, message, new Date(Date.now() + 86_400_000).toISOString());
    const expectedId = `<${queued.messageId}@example.test>`;
    expect(sendingInSent(alice)).toEqual([
      {
        messageId: expectedId,
        subject: message.message.subject,
        to: message.message.to,
        sender: alice.email,
        createdAt: expect.any(Number),
        error: null,
        state: "pending",
      },
    ]);
    expect(sendingInSent(bob)).toEqual([]);
    await runOutboxPass(Date.now() + 30_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[3].messageId).toBe(expectedId);
    expect(sendingInSent(alice)).toEqual([]);
  });
  it("filters scheduled mail before pagination, keeps delivery issues visible, and scopes both views", () => {
    const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const pending = [30, 10, 20].map((minutes) => enqueueSend(alice, message, later(minutes)));
    const failures = (["failed", "uncertain"] as const).map((state, index) => {
      const job = enqueueSend(alice, message, later(5 + index));
      db.update(schema.mailJob).set({ state }).where(eq(schema.mailJob.id, job.messageId)).run();
      return job.messageId;
    });
    const grant = createGrant(alice, { name: "Agent", scopes: ["mail:send"], expiresInDays: 1 });
    const proposal = enqueueSend(alice, message, undefined, { grantId: grant.id });
    for (let i = 0; i < 21; i++) {
      const job = enqueueSend(alice, message, later(1));
      cancelJob(alice, job.messageId);
    }
    const sent = enqueueSend(alice, message, later(1));
    db.update(schema.mailJob)
      .set({ state: "done" })
      .where(eq(schema.mailJob.id, sent.messageId))
      .run();
    enqueueSend(bob, message, later(1));
    const bobCancelled = enqueueSend(bob, message, later(1));
    cancelJob(bob, bobCancelled.messageId);

    const upcoming = listJobs(alice, 0, "upcoming");
    expect(upcoming.hasMore).toBe(false);
    expect(upcoming.items).toHaveLength(6);
    expect(upcoming.items.map((item) => item.id)).toEqual([
      proposal.messageId,
      ...failures,
      pending[1].messageId,
      pending[2].messageId,
      pending[0].messageId,
    ]);
    const first = listJobs(alice, 0, "history");
    const second = listJobs(alice, 20, "history");
    expect(first.items).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    expect(second.items).toHaveLength(2);
    expect(second.hasMore).toBe(false);
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(22);
    expect(
      [...first.items, ...second.items].every((item) => ["done", "cancelled"].includes(item.state)),
    ).toBe(true);
    expect(listJobs(bob, 0, "upcoming").items).toHaveLength(1);
    expect(listJobs(bob, 0, "history").items.map((item) => item.id)).toEqual([
      bobCancelled.messageId,
    ]);
    expect(listJobs(alice).items).toHaveLength(20);
  });

  it("keeps scheduled mail after browser sign-out, scopes reads, and cancels before dispatch", async () => {
    const session = await saveSession(alice);
    const queued = enqueueSend(alice, message, new Date(Date.now() + 60_000).toISOString());
    await deleteSession(session.id);
    expect(listJobs(alice).items).toHaveLength(1);
    expect(listJobs(bob).items).toHaveLength(0);
    expect(() => jobDetails(bob, queued.messageId)).toThrow("not found");
    expect(() => cancelJob(bob, queued.messageId)).toThrow("not found");
    await runOutboxPass();
    expect(send).not.toHaveBeenCalled();
    cancelJob(alice, queued.messageId);
    await runOutboxPass(Date.now() + 120_000);
    expect(send).not.toHaveBeenCalled();
    expect(readJob(alice, queued.messageId).credentials).toBeNull();
  });
  it("uses one durable message for a retried request and encrypts content at rest", async () => {
    const requestId = crypto.randomUUID();
    const first = enqueueSend(alice, message, undefined, { requestId });
    const again = enqueueSend(alice, message, undefined, { requestId });
    expect(again.messageId).toBe(first.messageId);
    expect(() =>
      enqueueSend(
        alice,
        { ...message, message: { ...message.message, subject: "changed" } },
        undefined,
        { requestId },
      ),
    ).toThrow("different message");
    const row = readJob(alice, first.messageId);
    expect(row.payload.toString()).not.toContain("Private");
    await Promise.all([runOutboxPass(Date.now() + 30_000), runOutboxPass(Date.now() + 30_000)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(readJob(alice, first.messageId).state).toBe("done");
  });
  it("requires owner approval of the exact revision, and revocation cancels queued work", async () => {
    const grant = createGrant(alice, { name: "Sender", scopes: ["mail:send"], expiresInDays: 1 });
    const proposed = enqueueSend(alice, message, undefined, { grantId: grant.id });
    await runOutboxPass(Date.now() + 60_000);
    expect(send).not.toHaveBeenCalled();
    expect(() => approveJob(bob, proposed.messageId, 1)).toThrow("not found");
    expect(() => approveJob(alice, proposed.messageId, 2)).toThrow("changed");
    approveJob(alice, proposed.messageId, 1);
    expect(() => approveJob(alice, proposed.messageId, 1)).toThrow("changed");
    expect(() => rescheduleJob(alice, proposed.messageId, 2)).toThrow("Cancel this agent proposal");
    revokeGrant(alice, grant.id);
    await runOutboxPass(Date.now() + 60_000);
    expect(send).not.toHaveBeenCalled();
    expect(readJob(alice, proposed.messageId).state).toBe("cancelled");
  });
  it("shows a missing hosted relay as a failed send with its reason in Sent", async () => {
    expect(bindHostedSending("shared")).toBe(true);
    try {
      send.mockImplementationOnce((smtp, imap, from, input) =>
        deliverMailboxMessage(smtp, imap, { ...input, from, attachments: undefined }),
      );
      const queued = enqueueSend(alice, message);
      await runOutboxPass(Date.now() + 30_000);
      await runOutboxPass(Date.now() + 60_000);
      const expected = {
        state: "failed",
        error: expect.stringContaining("enable mailbox sending"),
      };
      expect(jobStatus(alice, queued.messageId)).toEqual(expected);
      expect(() => jobStatus(bob, queued.messageId)).toThrow("not found");
      expect(sendingInSent(alice)[0]).toMatchObject(expected);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      db.delete(schema.mailInstance)
        .where(eq(schema.mailInstance.id, "hosted-sending-namespace"))
        .run();
    }
  });
  it("does not blindly resend when SMTP acknowledgement is uncertain", async () => {
    send.mockRejectedValueOnce(new Error("connection lost after DATA"));
    const queued = enqueueSend(alice, message);
    await runOutboxPass(Date.now() + 30_000);
    await runOutboxPass(Date.now() + 60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(readJob(alice, queued.messageId).state).toBe("uncertain");
  });
  it("keeps a submitted message visible if its Sent copy could not be saved, without retrying delivery", async () => {
    send.mockResolvedValueOnce({ messageId: "<sent@example.test>", sentCopySaved: false });
    const queued = enqueueSend(alice, message);
    await runOutboxPass(Date.now() + 30_000);
    await runOutboxPass(Date.now() + 60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(readJob(alice, queued.messageId).state).toBe("done");
    expect(sendingInSent(alice)[0]?.state).toBe("done");
  });
  it("makes cancellation lose cleanly after dispatch has started", async () => {
    let complete!: () => void;
    send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ messageId: "<sent>" });
        }),
    );
    const queued = enqueueSend(alice, message);
    const pass = runOutboxPass(Date.now() + 30_000);
    expect(() => cancelJob(alice, queued.messageId)).toThrow("already started");
    complete();
    await pass;
    expect(readJob(alice, queued.messageId).state).toBe("done");
  });
  it("quarantines interrupted claims without replaying them", async () => {
    const queued = enqueueSend(alice, message);
    db.update(schema.mailJob)
      .set({ state: "running", updatedAt: Date.now() - 360_000 })
      .where(eq(schema.mailJob.id, queued.messageId))
      .run();
    await runOutboxPass();
    expect(send).not.toHaveBeenCalled();
    expect(readJob(alice, queued.messageId).state).toBe("uncertain");
  });
  it("uses the existing sanitizer for HTML approval previews", () => {
    const queued = enqueueSend(alice, {
      from: alice.email,
      message: {
        ...message.message,
        html: '<p>Hello <a href="https://example.test">link</a></p><img src="https://tracker.test/a" onerror="alert(1)"><script>alert(1)</script>',
      },
    });
    const review = jobDetails(alice, queued.messageId);
    expect(review.previewHtml).toContain("https://example.test");
    expect(review.previewHtml).not.toMatch(/onerror|<script|src="https:\/\/tracker/);
  });
  it("restores scheduled content in a fresh process with the same instance identity", async () => {
    const queued = enqueueSend(alice, message, new Date(Date.now() + 3_600_000).toISOString());
    const script = `import { jobDetails } from './src/mail/outbox'; console.log(JSON.stringify(jobDetails(JSON.parse(process.argv[1]), process.argv[2]).payload));`;
    const child = Bun.spawn(
      [process.execPath, "-e", script, JSON.stringify(alice), queued.messageId],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          SQLITE_PATH: env.SQLITE_PATH,
          SESSION_ENCRYPTION_KEY: env.SESSION_ENCRYPTION_KEY,
        },
      },
    );
    const output = await new Response(child.stdout).text();
    const errors = await new Response(child.stderr).text();
    const exit = await child.exited;
    if (exit !== 0) throw new Error(errors);
    expect(JSON.parse(output)).toEqual(message);
  });
});

describe("snooze wake-ups", () => {
  it("recovers an interrupted wake-up without replaying an interrupted send", async () => {
    const add = spyOn(driver, "snoozeThreads").mockResolvedValue();
    const wake = spyOn(driver, "unsnoozeThreads").mockResolvedValue();
    try {
      const now = Date.now();
      const job = await snooze(alice, ["sleeping"], new Date(now + 30_000).toISOString());
      const queued = enqueueSend(alice, message);
      for (const id of [job.id, queued.messageId]) {
        db.update(schema.mailJob)
          .set({ state: "running", updatedAt: now - 360_000, dueAt: now - 1 })
          .where(eq(schema.mailJob.id, id))
          .run();
      }
      await runOutboxPass(now);
      expect(wake.mock.calls.map((call) => call[1].ids)).toEqual([["sleeping"]]);
      expect(readJob(alice, job.id).state).toBe("done");
      expect(readJob(alice, queued.messageId).state).toBe("uncertain");
      expect(send).not.toHaveBeenCalled();
    } finally {
      add.mockRestore();
      wake.mockRestore();
    }
  });

  it("retries an unavailable mailbox later and respects re-snoozing in the meantime", async () => {
    const add = spyOn(driver, "snoozeThreads").mockResolvedValue();
    const wake = spyOn(driver, "unsnoozeThreads")
      .mockRejectedValueOnce(new Error("IMAP connection unavailable"))
      .mockResolvedValue();
    try {
      const now = Date.now();
      const first = await snooze(alice, ["one", "two"], new Date(now + 30_000).toISOString());
      await runOutboxPass(now + 60_000);
      expect(readJob(alice, first.id).state).toBe("pending");
      expect(readJob(alice, first.id).credentials).not.toBeNull();
      await runOutboxPass(now + 61_000);
      expect(wake).toHaveBeenCalledTimes(1);
      await snooze(alice, ["one"], new Date(now + 600_000).toISOString());
      await runOutboxPass(now + 180_000);
      expect(wake.mock.calls.map((call) => call[1].ids)).toEqual([["one", "two"], ["two"]]);
      expect(readJob(alice, first.id).state).toBe("done");
      expect(readJob(alice, first.id).credentials).toBeNull();
    } finally {
      add.mockRestore();
      wake.mockRestore();
    }
  });

  it("wakes only the messages still belonging to a schedule after re-snoozing and manual unsnooze", async () => {
    const add = spyOn(driver, "snoozeThreads").mockResolvedValue();
    const wake = spyOn(driver, "unsnoozeThreads").mockResolvedValue();
    try {
      const first = await snooze(
        alice,
        ["one", "two", "three"],
        new Date(Date.now() + 30_000).toISOString(),
      );
      await snooze(alice, ["one"], new Date(Date.now() + 120_000).toISOString());
      await unsnooze(alice, ["three"]);
      expect(jobDetails(alice, first.id).payload).toEqual({ ids: ["two"] });
      await runOutboxPass(Date.now() + 60_000);
      expect(wake.mock.calls.map((call) => call[1].ids)).toEqual([["three"], ["two"]]);
      await runOutboxPass(Date.now() + 180_000);
      expect(wake.mock.calls[2]![1].ids).toEqual(["one"]);
      expect(add).toHaveBeenCalledTimes(2);
      expect(send).not.toHaveBeenCalled();
    } finally {
      add.mockRestore();
      wake.mockRestore();
    }
  });
});

describe("shared MIME encoding", () => {
  it("keeps Unicode, attachments and private Bcc in saved drafts and Sent copies", async () => {
    const mime = await composeRfc822({
      from: alice.email,
      to: ["recipient@example.test"],
      bcc: ["private@example.test"],
      subject: "Hello مرحبًا",
      text: "Plain contents",
      html: "<p>HTML contents</p>",
      attachments: decodeAttachments([
        {
          name: "file.txt",
          type: "text/plain",
          base64: Buffer.from("file bytes").toString("base64"),
        },
      ]),
    });
    const parsed = await simpleParser(mime);
    expect(parsed.subject).toBe("Hello مرحبًا");
    expect(parsed.bcc.text).toBe("private@example.test");
    expect(parsed.attachments[0].content.toString()).toBe("file bytes");
    expect(parsed.html).toBe("<p>HTML contents</p>");
  });
  it("reuses exact Message-ID lookup and preserves the old draft until APPEND succeeds", async () => {
    const operations: unknown[] = [];
    let accept = true;
    const client = {
      getMailboxLock: async () => ({ release() {} }),
      search: async () => [1, 2],
      async *fetch() {
        yield { uid: 1, envelope: { messageId: "<Draft@example.test>" } };
        yield { uid: 2, envelope: { messageId: "<draft@example.test>" } };
      },
      append: async () => {
        operations.push("append");
        return accept ? { uid: 3 } : false;
      },
      messageDelete: async (uids: number[]) => {
        operations.push(uids);
        return true;
      },
    };
    const connection = spyOn(imap, "withImap").mockImplementation(async (_auth, use) =>
      use(client as never),
    );
    try {
      const input = {
        id: "<Draft@example.test>",
        to: "recipient@example.test",
        subject: "Updated",
        body: "Draft text",
      };
      await createDraft(alice, input);
      expect(operations).toEqual(["append", [1]]);
      operations.length = 0;
      accept = false;
      await expect(createDraft(alice, input)).rejects.toThrow("Could not save");
      expect(operations).toEqual(["append"]);
    } finally {
      connection.mockRestore();
    }
  });
});

describe("mail MCP transport", () => {
  const result = (response: { content: { text: string }[]; isError?: boolean }) => {
    expect(response.isError).toBeUndefined();
    return JSON.parse(response.content[0]!.text);
  };

  it("publishes valid tool schemas and gates each privileged action independently", async () => {
    const owner = { ...alice, email: "discovery@example.test" };
    const { token } = createGrant(owner, {
      name: "All",
      scopes: mailPermissions.map((p) => p.scope),
      expiresInDays: 1,
    });
    const { tools } = (await (await request(token, "tools/list")).json()).result;
    expect(tools.map((tool: { name: string }) => tool.name).sort()).toEqual(
      Object.keys(mailToolLabels).sort(),
    );
    for (const tool of tools) expect(tool.inputSchema.type).toBe("object");
    expect(
      tools.find((tool: { name: string }) => tool.name === "mail_send").annotations.openWorldHint,
    ).toBe(true);
    const basic = createGrant(owner, {
      name: "Legacy",
      scopes: ["mail:read", "mail:draft", "mail:send"],
      expiresInDays: 1,
    });
    for (const name of [
      "mail_send",
      "mail_delete_draft",
      "mail_trash",
      "mail_delete",
      "mail_update_settings",
      "mail_manage_notification_channel",
      "mail_discard_newsletter_draft",
      "mail_schedule_newsletter",
      "mail_get_attachment",
      "mail_cancel_send",
    ]) {
      const denied = await call(basic.token, name, {
        ...message.message,
        requestId: crypto.randomUUID(),
        id: "uid:1",
      });
      expect(denied.content[0].text).toBe("Tool not granted.");
    }
    expect(listJobs(owner).items).toHaveLength(0);
  });

  it("limits newsletter access to the three read-only tools", async () => {
    const editor = { ...alice, email: "editor@example.test" };
    const reader = createGrant(editor, { name: "Inbox", scopes: ["mail:read", "mail:send-direct"], expiresInDays: 1 });
    const { token } = createGrant(editor, {
      name: "Newsletter reader",
      scopes: ["mail:newsletters"],
      expiresInDays: 1,
    });
    const { tools } = (await (await request(token, "tools/list")).json()).result;
    const names = tools.map((tool: { name: string }) => tool.name).sort();
    expect(names).toEqual([
      "mail_get_newsletter",
      "mail_list_newsletters",
      "mail_list_subscribers",
    ]);
    for (const name of names)
      expect((await call(reader.token, name)).content[0].text).toBe("Tool not granted.");
    expect(result(await call(token, "mail_list_newsletters"))).toMatchObject({ lists: [], campaigns: [] });
    expect((await call(token, "mail_send")).content[0].text).toBe("Tool not granted.");
  });

  it("rejects a newsletter write when the grant changes during hosted IMAP verification", async () => {
    const editor = { ...alice, email: "revoked-editor@example.test" };
    const { token, id } = createGrant(editor, {
      name: "Newsletter groups",
      scopes: ["mail:newsletters", "mail:newsletter-subscribers"],
      expiresInDays: 1,
    });
    const host = env.DEFAULT_IMAP_HOST;
    const port = env.DEFAULT_IMAP_PORT;
    expect(bindHostedSending("shared")).toBe(true);
    const probe = spyOn(imap, "probeImap")
      .mockImplementationOnce(async () => {
        manageAgent(editor, id, ["mail:newsletters"]);
        return true;
      })
      .mockResolvedValue(true);
    try {
      env.DEFAULT_IMAP_HOST = editor.imapHost;
      env.DEFAULT_IMAP_PORT = editor.imapPort;
      const denied = await call(token, "mail_create_subscriber_group", { name: "No access" });
      expect(denied.isError).toBe(true);
      expect(result(await call(token, "mail_list_newsletters")).lists).toEqual([]);
    } finally {
      probe.mockRestore();
      env.DEFAULT_IMAP_HOST = host;
      env.DEFAULT_IMAP_PORT = port;
      db.delete(schema.mailInstance)
        .where(eq(schema.mailInstance.id, "hosted-sending-namespace"))
        .run();
    }
  });

  it("rechecks hosted newsletter reads even while the MCP grant is valid", async () => {
    const editor = { ...alice, email: "hosted-editor@example.test" };
    const { token } = createGrant(editor, {
      name: "Newsletter reader",
      scopes: ["mail:newsletters"],
      expiresInDays: 1,
    });
    const host = env.DEFAULT_IMAP_HOST;
    const port = env.DEFAULT_IMAP_PORT;
    expect(bindHostedSending("shared")).toBe(true);
    const probe = spyOn(imap, "probeImap").mockResolvedValue(true);
    try {
      env.DEFAULT_IMAP_HOST = editor.imapHost;
      env.DEFAULT_IMAP_PORT = editor.imapPort;
      expect(result(await call(token, "mail_list_newsletters"))).toHaveProperty("campaigns");
      probe.mockResolvedValue(false);
      for (const name of ["mail_list_newsletters", "mail_list_subscribers", "mail_get_newsletter"]) {
        const denied = await call(token, name, name === "mail_get_newsletter" ? { id: crypto.randomUUID() } : {});
        expect(denied.isError).toBe(true);
        expect(denied.content[0].text).toBe("Mailbox access is no longer valid.");
      }
      probe.mockRejectedValueOnce(new Error("private IMAP details")).mockResolvedValue(true);
      const outage = await call(token, "mail_list_subscribers");
      expect(outage.isError).toBe(true);
      expect(outage.content[0].text).not.toContain("private IMAP details");
      expect(result(await call(token, "mail_list_newsletters"))).toHaveProperty("campaigns");
      env.DEFAULT_IMAP_HOST = "changed.example.test";
      expect((await call(token, "mail_list_newsletters")).isError).toBe(true);
      expect(probe).toHaveBeenCalledTimes(6);
    } finally {
      probe.mockRestore();
      env.DEFAULT_IMAP_HOST = host;
      env.DEFAULT_IMAP_PORT = port;
      db.delete(schema.mailInstance).where(eq(schema.mailInstance.id, "hosted-sending-namespace")).run();
    }
  });

  it("queues direct sends once, binds identity, enforces the undo window and limits status to the issuing connection", async () => {
    const sender = createGrant(alice, {
      name: "Sender",
      scopes: ["mail:send-direct"],
      expiresInDays: 1,
    });
    const other = createGrant(alice, {
      name: "Other",
      scopes: ["mail:send-direct"],
      expiresInDays: 1,
    });
    const payload = {
      ...message.message,
      requestId: crypto.randomUUID(),
      mailboxId: mailboxId(bob),
    };
    expect((await call(sender.token, "mail_send", message.message)).isError).toBe(true);
    expect(
      (await call(sender.token, "mail_send", { ...payload, fromEmail: bob.email })).isError,
    ).toBe(true);
    expect(
      (
        await call(sender.token, "mail_send", {
          ...payload,
          scheduleAt: new Date(Date.now() + 2 * 86400000).toISOString(),
        })
      ).isError,
    ).toBe(true);
    const start = Date.now();
    const queued = result(await call(sender.token, "mail_send", payload));
    expect(queued.state).toBe("pending");
    expect(queued.sendAt).toBeGreaterThanOrEqual(start + 15000);
    expect(result(await call(sender.token, "mail_send", payload))).toEqual(queued);
    expect(
      (await call(sender.token, "mail_send", { ...payload, subject: "Changed" })).isError,
    ).toBe(true);
    expect(listJobs(bob).items).toHaveLength(0);
    expect(listJobs(alice).items).toHaveLength(1);
    expect((await call(other.token, "mail_send_status", queued)).isError).toBe(true);
    await runOutboxPass(queued.sendAt - 1);
    expect(send).not.toHaveBeenCalled();
    await Promise.all([runOutboxPass(queued.sendAt), runOutboxPass(queued.sendAt)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![2]).toContain(alice.email);
    expect(send.mock.calls[0]![3].to).toEqual(message.message.to);
    expect(result(await call(sender.token, "mail_send_status", queued)).state).toBe("done");
  });

  it("separates proposals from direct sends across permission changes and expiry", async () => {
    for (const keep of ["mail:send", "mail:send-direct"] as const) {
      const grant = createGrant(alice, {
        name: "Mailer",
        scopes: ["mail:send", "mail:send-direct"],
        expiresInDays: 1,
      });
      const payload = { ...message.message, requestId: crypto.randomUUID() };
      const direct = result(await call(grant.token, "mail_send", payload));
      expect((await call(grant.token, "mail_prepare_send", payload)).isError).toBe(true);
      const proposal = result(
        await call(grant.token, "mail_prepare_send", { ...message.message, directSend: true }),
      );
      expect(proposal.state).toBe("approval");
      approveJob(alice, proposal.messageId, 1);
      manageAgent(alice, grant.id, [keep]);
      expect(jobStatus(alice, direct.messageId).state).toBe(
        keep === "mail:send-direct" ? "pending" : "cancelled",
      );
      expect(jobStatus(alice, proposal.messageId).state).toBe(
        keep === "mail:send" ? "pending" : "cancelled",
      );
      if (keep === "mail:send") revokeGrant(alice, grant.id);
      else
        db.update(schema.mailGrant)
          .set({ expiresAt: Date.now() - 1 })
          .where(eq(schema.mailGrant.id, grant.id))
          .run();
    }
    await runOutboxPass(Date.now() + 40000);
    expect(send).not.toHaveBeenCalled();
    expect(listJobs(alice).items.every((item) => item.state === "cancelled")).toBe(true);
  });

  it("requires attachment access to forward a file and rechecks after loading the original", async () => {
    const grant = createGrant(alice, {
      name: "Forward",
      scopes: ["mail:read", "mail:send-direct"],
      expiresInDays: 1,
    });
    const get = spyOn(mailRouteInternals, "getThread").mockResolvedValue({
      latest: { attachments: [{ filename: "invoice", contentType: "text/plain", body: "YQ==" }] },
    } as never);
    try {
      const args = {
        ...message.message,
        requestId: crypto.randomUUID(),
        isForward: true,
        originalMessageId: "uid:1",
      };
      expect((await call(grant.token, "mail_send", args)).isError).toBe(true);
      get.mockImplementationOnce(async () => {
        manageAgent(alice, grant.id, ["mail:send-direct"]);
        return { latest: { attachments: [] } } as never;
      });
      expect((await call(grant.token, "mail_send", args)).isError).toBe(true);
      expect(listJobs(alice).items).toHaveLength(0);
    } finally {
      get.mockRestore();
    }
  });

  it("sends an existing draft with its saved recipients and attachments only with file access", async () => {
    const draft = {
      subject: "Report",
      to: [{ email: "recipient@example.test" }],
      cc: [],
      bcc: [{ email: "copy@example.test" }],
      sender: { email: alice.email },
      references: "<first@example.test>",
      inReplyTo: "<first@example.test>",
      decodedBody: "<p>Here you go.</p>",
      attachments: [{ filename: "report.txt", contentType: "text/plain", body: "YQ==", size: 1 }],
    };
    const get = spyOn(driver, "getThread").mockResolvedValue({ latest: draft } as never);
    try {
      const limited = createGrant(alice, {
        name: "Limited",
        scopes: ["mail:read", "mail:send-direct"],
        expiresInDays: 1,
      });
      const args = { id: "uid:42", requestId: crypto.randomUUID() };
      const preview = result(await call(limited.token, "mail_get_draft", { id: args.id }));
      expect(preview.attachments[0].body).toBeUndefined();
      expect((await call(limited.token, "mail_send_draft", args)).isError).toBe(true);
      expect(listJobs(alice).items).toHaveLength(0);
      const allowed = createGrant(alice, {
        name: "Files",
        scopes: ["mail:read", "mail:send-direct", "mail:attachments"],
        expiresInDays: 1,
      });
      expect(
        (await call(allowed.token, "mail_send_draft", { ...args, to: [bob.email] })).isError,
      ).toBe(true);
      const queued = result(await call(allowed.token, "mail_send_draft", args));
      expect(get.mock.calls.at(-1)?.[2]).toBe("drafts");
      expect(jobDetails(alice, queued.messageId).payload).toMatchObject({
        message: {
          to: ["recipient@example.test"],
          bcc: ["copy@example.test"],
          inReplyTo: draft.inReplyTo,
          attachments: [{ name: "report.txt", base64: "YQ==", type: "text/plain" }],
        },
      });
    } finally {
      get.mockRestore();
    }
  });

  it("isolates draft deletion, flags, trash and permanent deletion by mailbox and folder", async () => {
    const ops: string[] = [];
    const connection = spyOn(imap, "withImap").mockImplementation(async (auth, use) => {
      expect(auth.user).toBe(alice.email);
      return use({
        getMailboxLock: async (folder: string) => {
          ops.push(folder);
          return { release() {} };
        },
        messageDelete: async (ids: number[]) => {
          ops.push("delete " + ids);
          return true;
        },
        messageMove: async (ids: number[], folder: string) => {
          ops.push("move " + ids + " " + folder);
          return true;
        },
      } as never);
    });
    try {
      const { token } = createGrant(alice, {
        name: "Clean",
        scopes: ["mail:delete-drafts", "mail:trash", "mail:organize"],
        expiresInDays: 1,
      });
      const input = { ids: ["uid:42"], folder: "trash", mailboxId: mailboxId(bob) };
      for (const label of ["INBOX", "SPAM", "\\Deleted", "$Snoozed"]) {
        expect(
          (await call(token, "mail_modify_labels", { ...input, addLabels: [label] })).isError,
        ).toBe(true);
      }
      expect((await call(token, "mail_trash", input)).isError).toBe(true);
      expect((await call(token, "mail_trash", { ...input, folder: "drafts" })).isError).toBe(true);
      expect((await call(token, "mail_delete", input)).isError).toBe(true);
      result(
        await call(token, "mail_delete_draft", {
          id: "uid:41",
          folder: "inbox",
          mailboxId: mailboxId(bob),
        }),
      );
      result(await call(token, "mail_trash", { ...input, folder: "inbox" }));
      const purge = createGrant(alice, {
        name: "Empty",
        scopes: ["mail:delete"],
        expiresInDays: 1,
      });
      expect((await call(purge.token, "mail_delete", { ...input, folder: "inbox" })).isError).toBe(
        true,
      );
      result(await call(purge.token, "mail_delete", input));
      expect(ops).toEqual(["Drafts", "delete 41", "INBOX", "move 42 Trash", "Trash", "delete 42"]);
    } finally {
      connection.mockRestore();
    }
  });

  it("limits saved templates and preferences to the authorized mailbox", async () => {
    const scopes = ["mail:settings", "mail:templates"] as const;
    const { token } = createGrant(alice, { name: "Editor", scopes: [...scopes], expiresInDays: 1 });
    const other = createGrant(bob, { name: "Other", scopes: [...scopes], expiresInDays: 1 });
    const template = result(
      await call(token, "mail_create_template", { name: "My reply", body: "Hello" }),
    );
    result(await call(other.token, "mail_delete_template", template));
    expect(
      result(await call(token, "mail_list_templates")).templates.map((t: { id: string }) => t.id),
    ).toContain(template.id);
    result(await call(token, "mail_delete_template", template));
    expect((await call(token, "mail_update_settings", { password: "invalid" })).isError).toBe(true);
    const prior = result(await call(token, "mail_get_settings")).settings;
    result(await call(token, "mail_update_settings", { timezone: "Asia/Tokyo" }));
    expect(result(await call(token, "mail_get_settings")).settings.timezone).toBe("Asia/Tokyo");
    expect(result(await call(other.token, "mail_get_settings")).settings.timezone).not.toBe(
      "Asia/Tokyo",
    );
    result(await call(token, "mail_update_settings", { timezone: prior.timezone }));
  });

  it("combines mailbox search with custom labels and never widens missing labels", async () => {
    const { token } = createGrant(
      { ...alice, email: "search@example.test" },
      { name: "Search", scopes: ["mail:read"], expiresInDays: 1 },
    );
    const searches: unknown[] = [];
    const client = {
      mailbox: { exists: 7, flags: new Set(["Work"]), permanentFlags: new Set(["Travel"]) },
      getMailboxLock: async () => ({ release() {} }),
      search: async (criteria: unknown) => {
        searches.push(criteria);
        return [];
      },
    } as unknown as ImapFlow;
    const connection = spyOn(imap, "withImap").mockImplementation(async (_auth, run) =>
      run(client),
    );
    try {
      result(
        await call(token, "mail_search", {
          q: "label:Work from:alex@example.org",
          folder: "important",
          labelIds: ["Travel"],
        }),
      );
      expect(searches).toEqual([
        {
          keyword: "$Important",
          from: "alex@example.org",
          or: [{ keyword: "Travel" }, { keyword: "Work" }],
        },
      ]);
      expect(result(await call(token, "mail_search", { q: "label:Missing" })).threads).toEqual([]);
      expect((await call(token, "mail_search", { labelIds: ["$Important"] })).isError).toBe(true);
      expect(searches).toHaveLength(1);
    } finally {
      connection.mockRestore();
    }
  });

  it("supports the standard MCP initialize and tools handshake over HTTP", async () => {
    const grant = createGrant(alice, {
      name: "SDK reader",
      scopes: ["mail:read"],
      expiresInDays: 1,
    });
    const listener = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    const client = new Client({ name: "mail-fixture", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${listener.port}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${grant.token}` } },
        }),
      );
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
        "mail_search",
        "mail_read",
        "mail_sender",
        "mail_list_drafts",
        "mail_get_draft",
        "mail_list_labels",
      ]);
      const result = await client.callTool({ name: "mail_prepare_send", arguments: {} });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
      listener.stop(true);
    }
  });
  it("rejects dashboard/session credentials, hostile origins, and revoked tokens", async () => {
    expect((await request("dashboard-token", "tools/list")).status).toBe(401);
    const grant = createGrant(alice, { name: "Reader", scopes: ["mail:read"], expiresInDays: 1 });
    expect(
      (await request(grant.token, "tools/list", {}, { Origin: "https://attacker.test" })).status,
    ).toBe(403);
    const result = await (await request(grant.token, "tools/list")).json();
    expect(result.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "mail_search",
      "mail_read",
      "mail_sender",
      "mail_list_drafts",
      "mail_get_draft",
      "mail_list_labels",
    ]);
    const forbidden = await (
      await request(grant.token, "tools/call", { name: "mail_prepare_send", arguments: {} })
    ).json();
    expect(forbidden.result.isError).toBe(true);
    revokeGrant(alice, grant.id);
    expect((await request(grant.token, "tools/list")).status).toBe(401);
  });
  it("creates a proposal but exposes no approval tool, even with approved:true", async () => {
    const grant = createGrant(alice, { name: "Sender", scopes: ["mail:send"], expiresInDays: 1 });
    const response = await (
      await request(grant.token, "tools/call", {
        name: "mail_prepare_send",
        arguments: {
          to: message.message.to,
          subject: "Proposed",
          text: "Please send",
          approved: true,
          mailboxId: mailboxId(bob),
        },
      })
    ).json();
    expect(response.result.isError).toBeUndefined();
    expect(listJobs(alice).items[0].state).toBe("approval");
    expect(listJobs(bob).items).toHaveLength(0);
    await runOutboxPass(Date.now() + 30_000);
    expect(send).not.toHaveBeenCalled();
    const approval = await (
      await request(grant.token, "tools/call", { name: "approveJob", arguments: {} })
    ).json();
    expect(approval.result.isError).toBe(true);
  });
  it("cannot forward mailbox content using send permission alone", async () => {
    const grant = createGrant(alice, {
      name: "Sender only",
      scopes: ["mail:send"],
      expiresInDays: 1,
    });
    const response = await (
      await request(grant.token, "tools/call", {
        name: "mail_prepare_send",
        arguments: {
          to: ["recipient@example.test"],
          subject: "Forward",
          isForward: true,
          originalMessageId: "<private@example.test>",
        },
      })
    ).json();
    expect(response.result.isError).toBe(true);
    expect(listJobs(alice).items).toHaveLength(0);
  });
});

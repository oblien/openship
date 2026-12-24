import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import net from 'node:net';
import dns from 'node:dns';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
import { sendMail } from '../src/lib/smtp';
import * as imap from '../src/lib/imap';
import { runOutboxPass, readJob } from '../src/mail/outbox';
import { db, schema } from '../src/db';
import { mailboxAuth } from '../src/mail/identity';
import { createGrant, revokeGrant } from '../src/mail/grants';
import { mailMcpRoutes } from '../src/mail/mcp';
import { mailRouter } from '../src/trpc/routes/mail';
import { simpleParser } from 'mailparser';

let dir: string;
let cert: Buffer;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'openship-test-smtp-'));
  writeFileSync(
    join(dir, 'openssl.cnf'),
    '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=cert\n[dn]\nCN=localhost\n[cert]\nsubjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\n',
  );
  const result = spawnSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-config',
    join(dir, 'openssl.cnf'),
    '-keyout',
    join(dir, 'key.pem'),
    '-out',
    join(dir, 'cert.pem'),
  ]);
  if (result.status !== 0) throw new Error(`Test certificate generation failed: ${result.stderr}`);
  cert = readFileSync(join(dir, 'cert.pem'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => mock.restore());

async function localSmtp(mode: 'tls' | 'starttls' | 'plaintext') {
  // Use Node's TLS server to test the shipped Bun client, including STARTTLS.
  const child = spawn('node', [join(import.meta.dir, 'fixtures/smtp-server.mjs'), mode, dir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const credentials: { credential: string; secure: boolean }[] = [];
  const deliveries: { delivered: boolean; secure: boolean }[] = [];
  const commands: string[] = [];
  const sockets = { size: 0 };
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`SMTP fixture exited: ${stderr}`)));
    lines.on('line', (line) => {
      const event = JSON.parse(line);
      if (event.port) resolve(event.port);
      if (event.credential) credentials.push(event);
      if (event.delivered) deliveries.push(event);
      if (event.command) commands.push(event.command);
      if (event.connection) sockets.size += event.connection;
    });
  });
  return {
    port,
    credentials,
    deliveries,
    commands,
    sockets,
    async close() {
      child.stdin.end('stop\n');
      const deadline = setTimeout(() => child.kill(), 1000);
      try {
        await exited;
      } finally {
        clearTimeout(deadline);
        lines.close();
      }
    },
  };
}

function routeTo(port: number, trust = true) {
  const connect = net.createConnection;
  const createTransport = nodemailer.createTransport;
  // Only redirect the TCP port to the fixture. Keep the logical SMTP hostname
  // and production TLS mode; explicitly trust the test CA, never skip validation.
  const connections = spyOn(net, 'createConnection').mockImplementation(
    (options: net.NetConnectOpts) => connect({ ...options, host: 'localhost', port }),
  );
  spyOn(nodemailer, 'createTransport').mockImplementation((options: SMTPTransport.Options) =>
    createTransport({ ...options, tls: { ...(trust ? { ca: cert } : {}) } }),
  );
  return connections;
}

const auth = (port = 465, host = 'localhost') => ({
  host,
  port,
  user: 'user@example.test',
  pass: 'test-only-password',
});
const message = {
  from: 'user@example.test',
  to: ['recipient@example.test'],
  subject: 'Fixture only',
  text: 'Not delivered outside the fixture.',
};
async function waitForClose(server: Awaited<ReturnType<typeof localSmtp>>) {
  const deadline = Date.now() + 1000;
  while (server.sockets.size && Date.now() < deadline) await Bun.sleep(5);
  expect(server.sockets.size).toBe(0);
}

describe('webmail submission over real local SMTP sockets', () => {
  it('accepts the mailbox address, formats its display name, and sends the scheduled message once', async () => {
    db.delete(schema.mailJob).run();
    const server = await localSmtp('starttls');
    const saved: Buffer[] = [];
    spyOn(imap, 'withImap').mockImplementation(async (_auth, use) =>
      use({
        append: async (_folder: string, body: Buffer) => {
          saved.push(body);
          return { uid: 1 };
        },
      } as never),
    );
    const mailbox = {
      email: 'user@example.test',
      name: 'Sender, Example',
      password: 'test-only-password',
      imapHost: 'localhost',
      imapPort: 993,
      smtpHost: 'localhost',
      smtpPort: 587,
    };
    try {
      routeTo(server.port);
      const caller = mailRouter.createCaller({
        session: { ...mailbox, sessionId: 'smtp-fixture', expiresAt: new Date(Date.now() + 3600_000) },
        ...mailboxAuth(mailbox),
        hono: null,
      });
      const { to, subject, text } = message;
      for (const displayName of [mailbox.name, mailbox.email]) {
        await expect(
          caller.send({ to, subject, text, fromEmail: `${displayName} <${mailbox.email}>` }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('fromEmail') });
      }
      await expect(
        caller.send({ to, subject, text, fromEmail: 'other@example.test' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const logo = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
      const queued = await caller.send({
        to,
        subject,
        text,
        message: '<div>Report<img src="data:image/gif;base64,' + logo + '"></div>',
        fromEmail: mailbox.email,
        attachments: [{
          name: 'report.txt',
          type: 'text/plain',
          base64: Buffer.from('report').toString('base64'),
        }],
        scheduleAt: new Date(Date.now() + 60_000).toISOString(),
      });
      await runOutboxPass();
      expect(server.deliveries).toHaveLength(0);
      await runOutboxPass(Date.now() + 120_000);
      await runOutboxPass(Date.now() + 180_000);
      await waitForClose(server);
      expect(server.deliveries).toEqual([{ delivered: true, secure: true }]);
      expect(readJob(mailbox, queued.messageId).state).toBe('done');
      expect(saved).toHaveLength(1);
      const sent = await simpleParser(saved[0]!, { skipImageLinks: true });
      expect(sent.messageId).toBe(`<${queued.messageId}@example.test>`);
      expect(sent.from?.value).toEqual([{ address: mailbox.email, name: mailbox.name }]);
      expect(sent.html).toContain('src="cid:image-1"');
      expect(sent.attachments).toHaveLength(2);
      expect(sent.attachments.find(file => file.filename === 'report.txt')?.content.toString()).toBe('report');
      const inline = sent.attachments.find(file => file.cid === 'image-1');
      expect(inline?.contentDisposition).toBe('inline');
      expect(inline?.content.toString('base64')).toBe(logo);
    } finally {
      db.delete(schema.mailJob).run();
      await server.close();
    }
  });
  it('delivers an MCP send once over STARTTLS after upgrading a draft-only token and saves its Sent copy', async () => {
    const server = await localSmtp('starttls');
    const mailbox = {
      email: 'agent@example.test', name: 'Mailbox owner', password: 'fixture',
      smtpHost: 'localhost', smtpPort: 587, imapHost: 'localhost', imapPort: 993,
    };
    const grant = createGrant(mailbox, { name: 'Local fixture', scopes: ['mail:draft'], expiresInDays: 1 });
    const copies: Buffer[] = [];
    spyOn(imap, 'withImap').mockImplementation(async (_auth, use) =>
      use({
        append: async (folder: string, body: Buffer) => {
          expect(folder).toBe('Sent');
          copies.push(body);
          return { uid: 1 };
        },
      } as never),
    );
    try {
      routeTo(server.port);
      const { token } = createGrant(mailbox, {
        replace: { id: grant.id, previousScopes: ['mail:draft'] },
        scopes: ['mail:draft', 'mail:send-direct'],
      });
      const requestId = crypto.randomUUID();
      const send = async () => {
        const response = await mailMcpRoutes.request('/', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'mail_send', arguments: { requestId, to: message.to, subject: message.subject, text: message.text } },
          }),
        });
        const { result } = await response.json();
        expect(result.isError).toBeUndefined();
        return JSON.parse(result.content[0].text);
      };
      const queued = await send();
      expect(queued.state).toBe('pending');
      await runOutboxPass(queued.sendAt);
      expect((await send()).state).toBe('done');
      await runOutboxPass(queued.sendAt + 60000);
      await waitForClose(server);
      expect(server.deliveries).toEqual([{ delivered: true, secure: true }]);
      expect(copies).toHaveLength(1);
      const sent = await simpleParser(copies[0]!);
      expect(sent.from?.value).toEqual([{ address: mailbox.email, name: mailbox.name }]);
      expect(sent.subject).toBe(message.subject);
    } finally {
      revokeGrant(mailbox, grant.id);
      db.delete(schema.mailJob).run();
      await server.close();
    }
  });

  it.each(['tls', 'starttls'] as const)(
    'sends with verified %s through the OS hostname resolver',
    async (mode) => {
      const server = await localSmtp(mode);
      try {
        const connections = routeTo(server.port);
        // Reproduce a valid but wrong DNS answer. Nodemailer must not bypass the
        // OS mapping by using this DNS-only result, as it did on the live host.
        const resolve4 = spyOn(dns, 'resolve4').mockImplementation(
          (_host: string, _options: unknown, callback: Function) => {
            callback(null, [{ address: '127.0.1.1', ttl: 60 }]);
          },
        );
        const resolve6 = spyOn(dns, 'resolve6');
        expect((await sendMail(auth(mode === 'tls' ? 465 : 587), message)).messageId).toContain(
          '@',
        );
        expect(connections).toHaveBeenCalledWith({
          host: 'localhost',
          port: mode === 'tls' ? 465 : 587,
        });
        expect(resolve4).not.toHaveBeenCalled();
        expect(resolve6).not.toHaveBeenCalled();
        // The SMTP response and fixture's JSONL travel on separate pipes. Wait
        // for its close event so the delivery report has arrived before asserting.
        await waitForClose(server);
        expect(server.credentials).toEqual([
          { credential: '\0user@example.test\0test-only-password', secure: true },
        ]);
        expect(server.deliveries).toEqual([{ delivered: true, secure: true }]);
        if (mode === 'starttls')
          expect(server.commands.indexOf('STARTTLS')).toBeLessThan(server.commands.indexOf('AUTH'));
      } finally {
        await server.close();
      }
    },
  );

  it.each(['tls', 'starttls'] as const)(
    'rejects an untrusted %s certificate without credentials',
    async (mode) => {
      const server = await localSmtp(mode);
      try {
        routeTo(server.port, false);
        await expect(sendMail(auth(mode === 'tls' ? 465 : 587), message)).rejects.toThrow();
        expect(server.credentials).toEqual([]);
        expect(server.deliveries).toEqual([]);
        await waitForClose(server);
      } finally {
        await server.close();
      }
    },
  );

  it.each(['tls', 'starttls'] as const)(
    'checks the configured hostname over %s despite a mapped socket address',
    async (mode) => {
      const server = await localSmtp(mode);
      try {
        routeTo(server.port);
        await expect(
          sendMail(auth(mode === 'tls' ? 465 : 587, 'wrong.example.test'), message),
        ).rejects.toThrow();
        expect(server.credentials).toEqual([]);
        expect(server.deliveries).toEqual([]);
        await waitForClose(server);
      } finally {
        await server.close();
      }
    },
  );

  it('refuses a STARTTLS downgrade before sending credentials', async () => {
    const server = await localSmtp('plaintext');
    try {
      routeTo(server.port);
      await expect(sendMail(auth(587), message)).rejects.toThrow();
      expect(server.commands).toContain('STARTTLS');
      expect(server.credentials).toEqual([]);
      expect(server.deliveries).toEqual([]);
      await waitForClose(server);
    } finally {
      await server.close();
    }
  });

  it('returns a refused connection without leaving a pending socket', async () => {
    const server = await localSmtp('tls');
    await server.close();
    const connections = routeTo(server.port);
    await expect(sendMail(auth(), message)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(connections.mock.results[0]!.value.destroyed).toBe(true);
  });

  it('bounds a stalled connection and destroys its socket', async () => {
    // Model a resolver which never finishes: no connect/error event arrives.
    const socket = new net.Socket();
    spyOn(net, 'createConnection').mockReturnValue(socket);
    await expect(sendMail(auth(), message)).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(socket.destroyed).toBe(true);
  }, 15_000);
});

import { managedAttachmentUsage } from '../src/lib/schemas';
import { configureSending } from '../src/mail/sending-settings';
import { runOutboxPass } from '../src/mail/outbox';
import { db, schema } from '../src/db';
import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { AppContext } from '../src/ctx';
import { mailRouteInternals, mailRouter } from '../src/trpc/routes/mail';

const ctx = {
  session: {
    sessionId: 'session-1',
    email: 'sender@example.com',
    name: 'Sender',
    password: 'password',
    imapHost: 'imap.example.com',
    imapPort: 993,
    smtpHost: 'smtp.example.com',
    smtpPort: 465,
    expiresAt: new Date('2099-01-01T00:00:00.000Z'),
  },
  imap: { host: 'imap.example.com', port: 993, user: 'sender@example.com', pass: 'password' },
  smtp: { host: 'smtp.example.com', port: 465, user: 'sender@example.com', pass: 'password' },
  hono: null,
} satisfies AppContext;

const attachment = {
  id: 'message-1-0',
  attachmentId: 'message-1-0',
  filename: 'report.txt',
  contentType: 'text/plain',
  mimeType: 'text/plain',
  size: 6,
  inline: false,
  body: Buffer.from('report').toString('base64'),
  headers: [],
};

const getThread = spyOn(mailRouteInternals, 'getThread');
const send = spyOn(mailRouteInternals, 'send');
const caller = mailRouter.createCaller(ctx);

beforeEach(() => {
  db.delete(schema.mailJob).run();
  getThread.mockReset();
  send.mockReset();
});

afterAll(() => {
  getThread.mockRestore();
  send.mockRestore();
});

describe('attachment byte routes', () => {
  it('estimates attachment sends on managed mailboxes and rejects excess before queueing', async () => {
    const email = 'hello@metered.test';
    configureSending('metered.test', 'https://cloud.example', 'opsh_pat_mail_fixture', 'key-id');
    const managed = mailRouter.createCaller({ ...ctx, session: { ...ctx.session, email } });
    expect(await managed.getEmailAliases()).toEqual([{ email, name: 'Sender', primary: true, managedSending: true }]);
    const MiB = 1024 * 1024;
    expect(managedAttachmentUsage([1, MiB - 1])).toEqual({ extra: 10, error: undefined });
    expect(managedAttachmentUsage([MiB, 1]).extra).toBe(11);
    await expect(managed.send({
      to: ['a@example.test'], subject: 'Too large', message: 'Test',
      attachments: [{ name: 'large.pdf', type: 'application/pdf', base64: Buffer.alloc(2 * MiB + 1).toString('base64') }],
    })).rejects.toThrow('2 MiB');
    await expect(managed.send({
      to: ['a@example.test'], subject: 'Inline quota', message: '<img src="data:image/png;base64,YQ==">',
      attachments: Array.from({ length: 10 }, () => ({ name: 'file.txt', type: 'text/plain', base64: 'YQ==' })),
    })).rejects.toThrow('10 files');
    expect(db.select().from(schema.mailJob).all()).toHaveLength(0);
  });

  it('quotes the original reply body and keeps the signature and thread headers', async () => {
    send.mockResolvedValueOnce({ messageId: 'reply-message' });

    await caller.send({
      to: [{ email: 'recipient@example.com' }],
      subject: 'Re: report',
      message: '<p>Reply</p><p>Sender signature</p>',
      originalMessage: '<p>Original report</p>',
      headers: { 'In-Reply-To': '<original@example.com>', References: '<original@example.com>' },
    });

    await runOutboxPass(Date.now() + 30_000);
    expect(send).toHaveBeenCalledWith(
      ctx.smtp,
      ctx.imap,
      '"Sender" <sender@example.com>',
      expect.objectContaining({
        html: '<p>Reply</p><p>Sender signature</p><blockquote><p>Original report</p></blockquote>',
        inReplyTo: '<original@example.com>',
        references: ['<original@example.com>'],
      }),
    );
    expect(send.mock.calls[0]![3].attachments).toBeUndefined();
  });

  it('loads download bytes from the requested mailbox', async () => {
    getThread.mockResolvedValueOnce({ latest: { attachments: [attachment] } } as never);

    await expect(
      caller.getMessageAttachments({ messageId: 'message-1', folder: 'sent' }),
    ).resolves.toEqual([attachment]);
    expect(getThread).toHaveBeenCalledWith(ctx.imap, 'message-1', 'sent', undefined, {
      includeAttachmentBytes: true,
    });
  });

  it('loads the original from its mailbox and keeps user-added forward attachments', async () => {
    getThread.mockResolvedValueOnce({
      latest: { decodedBody: '<p>Original</p>', attachments: [attachment] },
    } as never);
    send.mockResolvedValueOnce({ messageId: 'forwarded-message' });

    await caller.send({
      to: [{ email: 'recipient@example.com' }],
      subject: 'Fwd: report',
      message: '<p>Intro</p>',
      attachments: [{ name: 'added.txt', type: 'text/plain', base64: 'YWRkZWQ=' }],
      isForward: true,
      originalMessageId: 'message-1',
      originalFolder: 'archive',
    });

    expect(getThread).toHaveBeenCalledWith(ctx.imap, 'message-1', 'archive', undefined, {
      includeAttachmentBytes: true,
      preserveContentIds: true,
    });
    await runOutboxPass(Date.now() + 30_000);
    expect(send).toHaveBeenCalledWith(
      ctx.smtp,
      ctx.imap,
      '"Sender" <sender@example.com>',
      expect.objectContaining({
        html: '<p>Intro</p><p>Original</p>',
        attachments: [
          { name: 'report.txt', type: 'text/plain', base64: attachment.body },
          { name: 'added.txt', type: 'text/plain', base64: 'YWRkZWQ=' },
        ],
      }),
    );
  });

  it('sends a repeated design image once without replacing forwarded inline images', async () => {
    const original = '<img src="cid:Image-1">';
    getThread.mockResolvedValueOnce({
      latest: { decodedBody: original, attachments: [{ ...attachment, contentType: 'image/gif', contentId: 'Image-1' }] },
    } as never);
    send.mockResolvedValueOnce({ messageId: 'design-message' });
    const image = '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">';
    await caller.send({
      to: ['recipient@example.com'], subject: 'Design', message: '<div>' + image.repeat(2) + '</div>',
      isForward: true, originalMessageId: 'message-1',
    });
    await runOutboxPass(Date.now() + 30_000);
    const { html, attachments } = send.mock.calls[0]![3];
    expect(attachments).toHaveLength(2);
    expect(attachments?.[0]?.contentId).toBe('Image-1');
    const inserted = attachments?.[1];
    expect(inserted?.contentId).toBeTruthy();
    expect(inserted?.contentId).not.toBe('image-1');
    expect(inserted?.base64).toBe('R0lGODlhAQABAAAAACw=');
    expect(html).toBe('<div>' + ('<img src="cid:' + inserted?.contentId + '">').repeat(2) + '</div>' + original);
  });

  it('does not silently send a forward when its original cannot be loaded', async () => {
    getThread.mockResolvedValueOnce(null);

    await expect(
      caller.send({
        to: [{ email: 'recipient@example.com' }],
        subject: 'Fwd: missing',
        message: '<p>Intro</p>',
        isForward: true,
        originalMessageId: 'missing-message',
        originalFolder: 'trash',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(send).not.toHaveBeenCalled();
  });

  it('preserves a valid zero-byte attachment when forwarding', async () => {
    getThread.mockResolvedValueOnce({
      latest: {
        decodedBody: '<p>Original</p>',
        attachments: [{ ...attachment, filename: 'empty.txt', size: 0, body: '' }],
      },
    } as never);
    send.mockResolvedValueOnce({ messageId: 'forwarded-message' });

    await caller.send({
      to: ['recipient@example.com'],
      subject: 'Fwd: empty attachment',
      isForward: true,
      originalMessageId: 'message-1',
      originalFolder: 'sent',
    });

    await runOutboxPass(Date.now() + 30_000);
    expect(send).toHaveBeenCalledWith(
      ctx.smtp,
      ctx.imap,
      '"Sender" <sender@example.com>',
      expect.objectContaining({
        attachments: [{ name: 'empty.txt', type: 'text/plain', base64: '' }],
      }),
    );
  });
});

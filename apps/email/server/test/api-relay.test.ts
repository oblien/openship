import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { composeRfc822 } from '../src/lib/smtp';

const sender = 'mail@example.com';
const relay = fileURLToPath(new URL('../../docker/api-relay.py', import.meta.url));
const submission = async (raw: Buffer) => {
  const proc = Bun.spawn(['python3', '-I', '-c', [
    'import json, runpy, sys',
    'submit = runpy.run_path(sys.argv[1])["submission"]',
    'print(json.dumps(submit(sys.stdin.buffer.read(), sys.argv[2], sys.argv[2], ["to@example.com", "blind@example.com"], "queue1")))',
  ].join('\n'), relay, sender], { stdin: new Blob([raw]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (status) throw new Error(err);
  return JSON.parse(out);
};
const input = {
  from: 'Zoë <' + sender + '>', subject: 'Re: Notes', to: ['to@example.com', 'unenveloped@example.com'],
  text: 'Notes', html: '<img src="cid:logo">', inReplyTo: '<parent@example.com>', references: ['<parent@example.com>'],
};

test('the Postfix relay converts Nodemailer MIME, keeps envelope privacy and retries with the same key', async () => {
  const raw = await composeRfc822({
    ...input,
    attachments: [
      { filename: 'logo.png', cid: 'logo', contentType: 'image/png', content: Buffer.from([0, 1, 2]) },
      { filename: 'résumé.pdf', contentType: 'application/pdf', content: Buffer.from('notes') },
    ],
  });
  const payload = await submission(raw);
  expect(payload).toMatchObject({
    from: sender, fromName: 'Zoë', to: ['to@example.com'], bcc: ['blind@example.com'],
    inReplyTo: input.inReplyTo, references: input.references,
    attachments: [
      { filename: 'logo.png', contentId: 'logo', disposition: 'inline', contentType: 'image/png', content: 'AAEC' },
      { filename: 'résumé.pdf', disposition: 'attachment', contentType: 'application/pdf', content: 'bm90ZXM=' },
    ],
  });
  expect(await submission(raw)).toEqual(payload);
});

test('the relay accepts the combined boundary and rejects excess bytes without dropping files', async () => {
  const MiB = 1024 * 1024;
  const message = (...sizes: number[]) => composeRfc822({
    ...input, attachments: sizes.map(size => ({ filename: 'notes.txt', content: Buffer.alloc(size) })),
  });
  const payload = await submission(await message(2 * MiB, 2 * MiB, MiB));
  expect(payload.attachments).toHaveLength(3);
  await expect(submission(await message(2 * MiB + 1))).rejects.toThrow('2 MiB');
  await expect(submission(await message(2 * MiB, 2 * MiB, MiB + 1))).rejects.toThrow('5 MiB');
}, 15000);

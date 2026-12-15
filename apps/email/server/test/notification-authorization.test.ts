import { afterEach, beforeEach, expect, it } from 'bun:test';
import { z } from 'zod';
import { db, schema } from '../src/db';
import { deleteSession, getSession, saveSession, type SessionContext } from '../src/lib/session';
import {
  defineNotificationAuthorization,
  pruneNotificationAuthorizations,
} from '../src/mail/notifications/authorization';

const first = defineNotificationAuthorization('first', z.string(), z.string());
const second = defineNotificationAuthorization('second', z.string(), z.string());
const client = 'fixture';
let session: SessionContext;

beforeEach(async () => {
  const { id } = await saveSession({
    email: 'owner@example.test',
    password: 'fixture-password',
    imapHost: 'mail.example.test',
    imapPort: 993,
    smtpHost: 'mail.example.test',
    smtpPort: 587,
  });
  session = (await getSession(id))!;
});
afterEach(async () => {
  await deleteSession(session.sessionId);
});

it('isolates simultaneous providers and consumes only the selected approval', async () => {
  const a = first.begin(session, client, 'alpha');
  const b = second.begin(session, client, 'beta');
  const exchange = async (input: string) => input + '-credential';
  expect(await first.exchange(session, client, b, exchange)).toBe(false);
  expect(await second.exchange(session, client, a, exchange)).toBe(false);
  expect(await first.exchange(session, client, a, exchange)).toBe(true);
  expect(await second.exchange(session, client, b, exchange)).toBe(true);
  expect(first.review(session, 'different-app')).toBeUndefined();
  expect(first.review({ ...session, email: 'other@example.test' }, client)).toBeUndefined();
  expect(first.review({ ...session, password: 'changed' }, client)).toBeUndefined();
  const approval = first.review(session, client)!;
  expect(approval.config).toBe('alpha-credential');
  approval.consume();
  expect(() => approval.consume()).toThrow();
  expect(second.review(session, client)?.config).toBe('beta-credential');
  pruneNotificationAuthorizations(Date.now() + 11 * 60_000);
  expect(db.select().from(schema.notificationAuthorization).all()).toHaveLength(0);
});

it('rejects a replay during exchange and discards a late result even after its replacement is cancelled', async () => {
  const state = first.begin(session, client, 'original');
  let complete!: (value: string) => void;
  const delayed = first.exchange(
    session,
    client,
    state,
    () =>
      new Promise<string>((resolve) => {
        complete = resolve;
      }),
  );
  expect(await first.exchange(session, client, state, async () => 'replay')).toBe(false);
  const fresh = first.begin(session, client, 'fresh');
  expect(await first.exchange(session, client, fresh, async () => null)).toBe(false);
  complete('stale credential');
  expect(await delayed).toBe(false);
  expect(first.review(session, client)).toBeUndefined();
});

it('rolls back consumption with the surrounding transaction and rejects a superseded approval', async () => {
  const state = first.begin(session, client, 'original');
  await first.exchange(session, client, state, async () => 'credential');
  const draft = first.review(session, client)!;
  expect(() =>
    db.transaction((tx) => {
      draft.consume(tx);
      throw new Error('channel insert failed');
    }),
  ).toThrow('channel insert failed');
  expect(first.review(session, client)?.id).toBe(draft.id);
  const replacement = first.begin(session, client, 'replacement');
  await first.exchange(session, client, replacement, async () => 'new credential');
  expect(() => draft.consume()).toThrow();
  expect(first.review(session, client)?.config).toBe('new credential');
});

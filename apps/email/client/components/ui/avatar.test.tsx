import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MailboxAvatar, mailboxInitials } from './avatar';

it.each([
  ['OpenShip Team', 'updates@example.org', 'OT'],
  ['  María del Río  ', 'maria@example.org', 'MR'],
  ['E\u0301lodie', 'me@example.org', 'É'],
  ['أحمد محمود', 'hello@example.org', 'أم'],
  ['📬', 'support@example.org', 'S'],
  ['team.inbox@company.example', 'team.inbox@company.example', 'TI'],
  [null, 'kai_chen+orders@example.org', 'KC'],
  [' ', 'billing+invoices@example.org', 'B'],
  [null, '___@example.org', '@'],
])('derives local initials for %s and %s', (name, email, expected) => {
  expect(mailboxInitials(email, name)).toBe(expected);
});

it('labels the fallback with the full name and keeps its tint when the account is renamed', () => {
  const avatar = (name: string, email: string) =>
    renderToStaticMarkup(<MailboxAvatar account={{ name, email }} />);
  const first = avatar('OpenShip Team', 'updates@example.org');
  expect(first).toContain('aria-label="OpenShip Team"');
  expect(first).toContain('>OT</span>');
  expect(first).not.toContain('<img');
  expect(first.replace('OpenShip Team', 'Operations Team')).toBe(
    avatar('Operations Team', 'Updates@example.org'),
  );
});

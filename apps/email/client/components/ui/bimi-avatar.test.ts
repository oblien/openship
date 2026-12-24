import { expect, it } from 'bun:test';
import { senderInitial } from './bimi-avatar';

it.each([
  ['دراكسون فيرجينيا', 'sender@example.com', 'د'],
  ['“Élodie”', 'sender@example.com', 'É'],
  ['📬', 'alice@example.com', 'A'],
  [undefined, undefined, '?'],
])('chooses the avatar initial for %s', (name, email, initial) => {
  expect(senderInitial(name, email)).toBe(initial);
});

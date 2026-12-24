import { expect, it } from 'bun:test';
import { recipientAddresses } from './recipient-addresses';

it('keeps quoted names together and extracts only the delivery addresses', () => {
  expect(recipientAddresses('"Carter, Alice" <alice@example.org>, Sam <sam@example.org>'))
    .toEqual(['alice@example.org', 'sam@example.org']);
});

it('accepts semicolons, spaces and line breaks when pasting recipients', () => {
  expect(recipientAddresses('alice@example.org; sam@example.org\nother@example.org'))
    .toEqual(['alice@example.org', 'sam@example.org', 'other@example.org']);
});

it('leaves an incomplete list for correction without committing a subset', () => {
  expect(recipientAddresses('alice@example.org; sam@')).toEqual([]);
  expect(recipientAddresses('broken@@example.org')).toEqual([]);
});

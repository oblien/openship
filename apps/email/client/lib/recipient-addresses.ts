import { parseAddressList, parseOneAddress } from 'email-addresses';

// Accept mail headers with display names and plain address lists pasted from a spreadsheet.
export function recipientAddresses(text: string): string[] {
  const input = text.trim();
  if (!input) return [];
  const options = { rejectTLD: true, rfc6532: true };
  const parsed = parseAddressList({ ...options, input }) ??
    (input.includes(';') ? parseAddressList({ ...options, input, addressListSeparator: ';' }) : null);
  if (parsed) {
    return parsed.flatMap(item => item.type === 'mailbox' ? [item.address] : item.addresses.map(mailbox => mailbox.address));
  }

  const addresses: string[] = [];
  for (const part of input.split(/[,;\s]+/).filter(Boolean)) {
    const mailbox = parseOneAddress({ ...options, input: part });
    if (mailbox?.type !== 'mailbox' || mailbox.address !== part) return [];
    addresses.push(mailbox.address);
  }
  return addresses;
}

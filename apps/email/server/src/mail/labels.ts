import { withImap, type ImapAuth } from '../lib/imap';

export function listLabels(auth: ImapAuth) {
  return withImap(auth, async (client) => {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const mb = client.mailbox;
      const flags =
        typeof mb === 'object' && mb && 'permanentFlags' in mb
          ? ((mb as { permanentFlags?: Iterable<string> }).permanentFlags ?? [])
          : [];
      return [...flags]
        .filter((f) => {
          // \Seen, \Flagged, \Deleted, etc. - IMAP system flags
          if (f.startsWith('\\')) return false;
          // \* = "any keyword allowed"
          if (f === '\\*') return false;
          // $Important, $Snoozed, $MDNSent, $Forwarded, $Junk, $NotJunk -
          // RFC 5788 / vendor-namespaced system keywords. Exposing them
          // as user labels in the sidebar is wrong: clicking $Important
          // tries to navigate to /mail/$Important, which the server can't
          // map to a real folder and silently falls back to INBOX.
          // $Important specifically already has its own /mail/important
          // virtual folder; $Snoozed has /mail/snoozed.
          if (f.startsWith('$')) return false;
          return true;
        })
        .map((name) => ({ id: name, name, color: undefined, type: 'user' }));
    } finally {
      lock.release();
    }
  });
}

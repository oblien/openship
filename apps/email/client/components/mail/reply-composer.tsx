import { useUndoSend } from '@/hooks/use-undo-send';
import { constructReplyBody, constructForwardBody } from '@/lib/utils';
import { useActiveConnection } from '@/hooks/use-connections';
import { useEmailAliases } from '@/hooks/use-email-aliases';
import { getReplyDefaults, type ReplyMode } from '@/lib/reply-defaults';
import { EmailComposer } from '../create/email-composer';
import { useHotkeysContext } from 'react-hotkeys-hook';
import { useSendMail } from '@/hooks/use-send-mail';
import { useSettings } from '@/hooks/use-settings';
import { useThread } from '@/hooks/use-threads';
import { serializeFiles } from '@/lib/schemas';
import { useDraft } from '@/hooks/use-drafts';
import type { Sender } from '@/types';
import { useQueryState } from 'nuqs';
import { useEffect, useMemo } from 'react';
import { useParams } from 'react-router';

interface ReplyComposeProps {
  messageId?: string;
}

export default function ReplyCompose({ messageId }: ReplyComposeProps) {
  const [mode, setMode] = useQueryState('mode');
  const { folder } = useParams<{ folder: string }>();
  const { enableScope, disableScope } = useHotkeysContext();
  const { data: aliases } = useEmailAliases();

  const [draftId, setDraftId] = useQueryState('draftId');
  const [threadId] = useQueryState('threadId');
  const [, setActiveReplyId] = useQueryState('activeReplyId');
  const { data: emailData, refetch, latestDraft } = useThread(threadId);
  const { data: draft } = useDraft(draftId ?? null);
  const sendEmail = useSendMail();
  const { data: activeConnection } = useActiveConnection();
  const { data: settings, isLoading: settingsLoading } = useSettings();
  const { handleUndoSend } = useUndoSend();

  // Find the specific message to reply to
  const replyToMessage =
    (messageId && emailData?.messages.find((msg) => msg.id === messageId)) || emailData?.latest;

  const replyDefaults = useMemo(() => {
    if (!replyToMessage || !mode || !activeConnection?.email) {
      return { to: [], cc: [], subject: '' };
    }

    return getReplyDefaults(replyToMessage, mode as ReplyMode, [
      activeConnection.email,
      ...(aliases ?? []).map((alias) => alias.email),
    ]);
  }, [activeConnection?.email, aliases, mode, replyToMessage]);

  const handleSendEmail = async (data: {
    fromName?: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    message: string;
    attachments: File[];
    scheduleAt?: string;
  }) => {
    if (!replyToMessage || !activeConnection?.email) {
      throw new Error('The original message or mailbox is unavailable.');
    }

    const toRecipients: Sender[] = data.to.map((email) => ({
      email,
      name: email.split('@')[0] || 'User',
    }));

    const ccRecipients: Sender[] | undefined = data.cc
      ? data.cc.map((email) => ({
          email,
          name: email.split('@')[0] || 'User',
        }))
      : undefined;

    const bccRecipients: Sender[] | undefined = data.bcc
      ? data.bcc.map((email) => ({
          email,
          name: email.split('@')[0] || 'User',
        }))
      : undefined;

    const emailBody =
      mode === 'forward'
        ? constructForwardBody(
            data.message,
            new Date(replyToMessage.receivedOn || '').toLocaleString(),
            { ...replyToMessage.sender, subject: replyToMessage.subject },
            toRecipients,
            //   replyToMessage.decodedBody,
          )
        : constructReplyBody(
            data.message,
            new Date(replyToMessage.receivedOn || '').toLocaleString(),
            replyToMessage.sender,
            toRecipients,
            //   replyToMessage.decodedBody,
          );

    // Use the RFC Message-ID, never an IMAP UID or the provider's receipt ID.
    const parent = mode !== 'forward' && replyToMessage?.messageId;
    const validId = (id: string) => id.length <= 254 && /^<[!-;=?A-~]+@[!-;=?A-~]+>$/.test(id);
    const inReplyTo = parent && validId(parent) ? parent : undefined;
    const references = inReplyTo
      ? [...(replyToMessage?.references ?? '').split(/\s+/).filter(validId).slice(-31), inReplyTo]
      : [];
    while (references.join(' ').length > 986) references.shift();

    const result = await sendEmail({
      to: toRecipients,
      cc: ccRecipients,
      bcc: bccRecipients,
      subject: data.subject,
      message: emailBody,
      attachments: await serializeFiles(data.attachments),
      fromName: data.fromName,
      fromEmail: activeConnection.email,
      draftId: draftId ?? undefined,
      ...(inReplyTo && {
        headers: { 'In-Reply-To': inReplyTo, References: references.join(' ') },
      }),
      threadId: replyToMessage?.threadId,
      isForward: mode === 'forward',
      originalMessage: replyToMessage.decodedBody,
      originalMessageId: replyToMessage?.id,
      originalFolder: folder,
      scheduleAt: data.scheduleAt,
    });

    // Reset states
    setMode(null);
    await refetch();

    handleUndoSend(result, {
      fromName: data.fromName,
      to: data.to,
      cc: data.cc,
      bcc: data.bcc,
      subject: data.subject,
      message: data.message,
      attachments: data.attachments,
      scheduleAt: data.scheduleAt,
    });
  };

  useEffect(() => {
    if (mode) {
      enableScope('compose');
    } else {
      disableScope('compose');
    }
    return () => {
      disableScope('compose');
    };
  }, [mode, enableScope, disableScope]);

  const ensureEmailArray = (
    emails: string | string[] | Array<{ email?: string; name?: string }> | undefined | null,
  ): string[] => {
    if (!emails) return [];
    if (Array.isArray(emails)) {
      return emails
        .map((entry) => {
          if (typeof entry === 'string') return entry;
          return entry?.email ?? '';
        })
        .filter((s) => s.length > 0)
        .map((email) => email.trim().replace(/[<>]/g, ''));
    }
    if (typeof emails === 'string') {
      return emails
        .split(',')
        .map((email) => email.trim())
        .filter((email) => email.length > 0)
        .map((email) => email.replace(/[<>]/g, ''));
    }
    return [];
  };

  if (!mode || !emailData) return null;

  return (
    <div className="w-full rounded-2xl overflow-visible border">
      <EmailComposer
        editorClassName="min-h-[50px]"
        className="w-full max-w-none! pb-1 overflow-visible"
        onSendEmail={handleSendEmail}
        onClose={async () => {
          setMode(null);
          setDraftId(null);
          setActiveReplyId(null);
        }}
        initialFromName={draft?.fromName}
        initialMessage={draft?.content ?? latestDraft?.decodedBody}
        initialTo={draft?.to != null ? ensureEmailArray(draft.to) : replyDefaults.to}
        initialCc={draft?.cc != null ? ensureEmailArray(draft.cc) : replyDefaults.cc}
        initialBcc={ensureEmailArray(draft?.bcc)}
        initialSubject={draft?.subject ?? replyDefaults.subject}
        autofocus={true}
        settingsLoading={settingsLoading}
        replyingTo={replyToMessage?.sender.email}
      />
    </div>
  );
}

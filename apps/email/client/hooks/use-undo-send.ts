import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { useTRPC, useTRPCClient } from '@/providers/query-provider';
import { undoStorageKey } from '@/lib/undo-storage';
import type { AppRouter } from '@zero/server/trpc';
import type { inferRouterOutputs } from '@trpc/server';
import { serializeFiles } from '@/lib/schemas';

export type EmailData = {
  fromName?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  message: string;
  attachments: File[];
  scheduleAt?: string;
};

type SerializableEmailData = Omit<EmailData, 'attachments'> & {
  attachments: Awaited<ReturnType<typeof serializeFiles>>;
};

export const useUndoSend = () => {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const client = useTRPCClient();
  const { mutateAsync: unsendEmail } = useMutation(trpc.mail.unsend.mutationOptions());

  const storageKey = undoStorageKey();
  const handleUndoSend = (result: inferRouterOutputs<AppRouter>['mail']['send'], emailData?: EmailData) => {
    if (undoStorageKey() !== storageKey) return;
    const refreshSent = () => {
      void cache.invalidateQueries({ queryKey: trpc.mail.listThreads.infiniteQueryKey({ folder: 'sent' }) });
      void cache.invalidateQueries({ queryKey: trpc.outbox.pathKey() });
    };
    const cancel = async (messageId: string) => {
      if (!storageKey || undoStorageKey() !== storageKey) {
        throw new Error('Switch back to the original mailbox to cancel this message.');
      }
      await unsendEmail({ messageId });
      refreshSent();
    };
    const { messageId, sendAt } = result;
    const toastId = 'send-' + messageId;
    function showDelivery(state: typeof result.state, error: string | null) {
      const options = { id: toastId, action: undefined, description: error ?? undefined, closeButton: true };
      if (state === 'failed') toast.error('Send failed', { ...options, duration: Infinity });
      else if (state === 'uncertain') toast.warning('Delivery unconfirmed', { ...options, duration: Infinity });
      else if (state === 'done') toast.success('Email sent', options);
      else if (state === 'cancelled') toast.dismiss(toastId);
      else return false;
      return true;
    }
    if (result.state === 'cancelled') { toast.info('Send cancelled', { id: toastId }); return; }
    if (showDelivery(result.state, result.error)) return;

    const timeRemaining = Math.max(0, sendAt - Date.now());
    const wasUserScheduled = Boolean(emailData?.scheduleAt);
    // Keep watching immediate sends when the composer closes. Only read the small
    // status projection, and stop if the user changes mailboxes.
    if (storageKey && !wasUserScheduled) {
      const watch = async () => {
        const deadline = sendAt + 6 * 60_000;
        let delay = timeRemaining + 1200;
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, delay));
          if (undoStorageKey() !== storageKey) return;
          const status = await client.outbox.status.query({ id: messageId }).catch(() => null);
          if (undoStorageKey() !== storageKey) return;
          if (status && showDelivery(status.state, status.error)) {
            refreshSent();
            return;
          }
          delay = Math.min(Math.max(2000, delay * 2), 15000);
        }
      };
      void watch();
    }

    if (timeRemaining > 0) {
      if (wasUserScheduled) {
        toast.success('Email scheduled', {
          action: {
            label: 'Undo',
            onClick: async () => {
              try {
                await cancel(messageId);
                toast.info('Schedule cancelled');
              } catch {
                toast.error('Failed to cancel');
              }
            },
          },
          duration: Math.min(timeRemaining, 30_000),
          closeButton: true,
        });
      } else {
        toast.info('Sending…', {
          id: toastId,
          action: {
            label: 'Undo',
            onClick: async () => {
              try {
                await cancel(messageId);

                if (emailData) {
                  const serializedAttachments = await serializeFiles(emailData.attachments);
                  const serializableData: SerializableEmailData = {
                    ...emailData,
                    attachments: serializedAttachments,
                  };
                  const key = storageKey;
                  if (key) {
                    try {
                      sessionStorage.setItem(key, JSON.stringify(serializableData));
                    } catch {
                      toast.info('Send cancelled. The original is available in Scheduled.');
                    }
                  }
                }

                if (undoStorageKey() !== storageKey) return;
                const url = new URL(window.location.href);
                url.searchParams.delete('activeReplyId');
                url.searchParams.delete('mode');
                url.searchParams.delete('draftId');
                url.searchParams.set('isComposeOpen', 'true');
                window.history.replaceState({}, '', url.toString());

                toast.info('Send cancelled');
              } catch {
                toast.error('Failed to cancel');
              }
            },
          },
          duration: Math.min(timeRemaining, 30_000),
          closeButton: true,
        });
      }
    } else toast.info('Sending…', { id: toastId });
  };

  return { handleUndoSend };
};

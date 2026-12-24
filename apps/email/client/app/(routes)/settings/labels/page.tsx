import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SettingsCard } from '@/components/settings/settings-card';
import { LabelDialog } from '@/components/labels/label-dialog';
import { ScrollArea } from '@/components/ui/scroll-area';

import { Separator } from '@/components/ui/separator';
import { useTRPC } from '@/providers/query-provider';
import { useMutation } from '@tanstack/react-query';
import { MailIcon } from '@/components/icons/mail-icons';
import { type Label as LabelType } from '@/types';
import { Button } from '@/components/ui/button';

import { useLabels } from '@/hooks/use-labels';

import { Badge } from '@/components/ui/badge';

import { m } from '@/paraglide/messages';

import { useState } from 'react';
import { toast } from 'sonner';

export default function LabelsPage() {
  const { userLabels: labels, isLoading, error, refetch } = useLabels();
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingLabel, setEditingLabel] = useState<LabelType | null>(null);

  const trpc = useTRPC();
  const { mutateAsync: createLabel } = useMutation(trpc.labels.create.mutationOptions());
  const { mutateAsync: updateLabel } = useMutation(trpc.labels.update.mutationOptions());
  const { mutateAsync: deleteLabel } = useMutation(trpc.labels.delete.mutationOptions());

  const handleSubmit = async (data: LabelType) => {
    await toast.promise(
      editingLabel
        ? updateLabel({ id: editingLabel.id!, name: data.name, color: data.color })
        : createLabel({ color: data.color, name: data.name }),
      {
        loading: m['common.labels.savingLabel'](),
        success: m['common.labels.saveLabelSuccess'](),
        error: m['common.labels.failedToSavingLabel'](),
      },
    );
  };

  const handleDelete = async (id: string) => {
    toast.promise(deleteLabel({ id }), {
      loading: m['common.labels.deletingLabel'](),
      success: m['common.labels.deleteLabelSuccess'](),
      error: m['common.labels.failedToDeleteLabel'](),
      finally: async () => {
        await refetch();
      },
    });
  };

  const handleEdit = (label: LabelType) => {
    setEditingLabel(label);
    setIsDialogOpen(true);
  };

  return (
    <div className="grid gap-6">
      <SettingsCard
        title={m['pages.settings.labels.title']()}
        description={m['pages.settings.labels.description']()}
        action={
          <LabelDialog
            trigger={
              <Button>
                <MailIcon name="plus" />
                {m['common.mail.createNewLabel']()}
              </Button>
            }
            editingLabel={editingLabel}
            open={isDialogOpen}
            onOpenChange={(open) => {
              setIsDialogOpen(open);
              if (!open) setEditingLabel(null);
            }}
            onSubmit={handleSubmit}
            onSuccess={refetch}
          />
        }
      >
        <div className="space-y-6">
          <Separator />
          <ScrollArea className="h-full pr-4">
            <div className="space-y-4">
              {isLoading && !error ? (
                <div className="flex h-32 items-center justify-center">
                  <div className="h-4 w-4 animate-spin rounded-full border-2 border-neutral-900 border-t-transparent dark:border-white dark:border-t-transparent" />
                </div>
              ) : error ? (
                <p className="text-muted-foreground py-4 text-center text-sm">{error.message}</p>
              ) : labels?.length === 0 ? (
                <p className="text-muted-foreground py-4 text-center text-sm">
                  {m['common.mail.noLabelsAvailable']()}
                </p>
              ) : (
                <div className="grid gap-2 @xl:grid-cols-2">
                  {labels?.map((label) => {
                    return (
                      <div
                        key={label.id}
                        className="bg-muted/40 flex min-w-0 items-center justify-between gap-3 rounded-xl px-3 py-2"
                      >
                        <div className="flex min-w-0 items-center">
                          <Badge
                            className="min-w-0 px-2 py-1"
                            style={{
                              backgroundColor: label.color?.backgroundColor,
                              color: label.color?.textColor,
                            }}
                          >
                            <span className="truncate">{label.name}</span>
                          </Badge>
                        </div>
                        <div className="flex items-center gap-1 text-muted-foreground">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={m['common.labels.editLabel']()}
                                className="size-8"
                                onClick={() => handleEdit(label)}
                              >
                                <MailIcon name="pen" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent className="dark:bg-panelDark mb-1 bg-white">
                              {m['common.labels.editLabel']()}
                            </TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={m['common.labels.deleteLabel']()}
                                className="size-8 hover:bg-rose-500/10"
                                onClick={() => handleDelete(label.id!)}
                              >
                                <MailIcon name="trash" className="text-rose-500" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent className="dark:bg-panelDark mb-1 bg-white">
                              {m['common.labels.deleteLabel']()}
                            </TooltipContent>
                          </Tooltip>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </ScrollArea>
        </div>
      </SettingsCard>
    </div>
  );
}

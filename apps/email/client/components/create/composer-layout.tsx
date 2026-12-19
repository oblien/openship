import { EditorContent, type Editor } from '@tiptap/react';
import type { ComponentProps, ReactNode } from 'react';
import { Type } from 'lucide-react';
import { DialogClose } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { X } from '@/components/icons/icons';
import { m } from '@/paraglide/messages';
import { cn } from '@/lib/utils';
import './prosemirror.css';

type LayoutProps = { children: ReactNode; className?: string };

export function ComposerWindow({ children, tools }: { children: ReactNode; tools?: ReactNode }) {
  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-1 p-2 sm:p-4">
      <div className="flex w-full max-w-[750px] shrink-0 items-center gap-3">
        <DialogClose asChild>
          <button
            type="button"
            aria-label="Close composer"
            className="dark:bg-panelDark flex items-center gap-1 rounded-lg bg-[#F0F0F0] px-2 py-1 hover:bg-gray-100 dark:hover:bg-[#404040] transition-colors cursor-pointer"
          >
            <X className="fill-muted-foreground mt-0.5 h-3.5 w-3.5 dark:fill-[#929292]" />
            <span className="text-muted-foreground text-sm font-medium dark:text-white">esc</span>
          </button>
        </DialogClose>
        {tools}
      </div>
      {children}
    </div>
  );
}

export function ComposerFrame({ children, className }: LayoutProps) {
  return (
    <div
      className={cn(
        'flex min-h-0 max-h-[500px] w-full max-w-[750px] flex-col overflow-hidden rounded-2xl bg-[#FAFAFA] shadow-sm dark:bg-[#202020]',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function ComposerFields({ children }: { children: ReactNode }) {
  return (
    <div className="no-scrollbar dark:bg-panelDark flex min-h-0 flex-1 flex-col overflow-y-auto rounded-2xl">
      {children}
    </div>
  );
}

export function ComposerSubject({ children, ...input }: ComponentProps<'input'>) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b p-3">
      <label className="flex min-w-0 flex-1 items-center gap-2">
        <span className="text-sm font-medium text-muted-foreground dark:text-[#8C8C8C]">
          Subject:
        </span>
        <input
          className="h-5 min-w-0 flex-1 bg-transparent text-sm font-normal leading-normal text-black placeholder:text-[#797979] focus:outline-none dark:text-white/90"
          placeholder={m['common.searchBar.subject']()}
          {...input}
        />
      </label>
      {children}
    </div>
  );
}

export function ComposerBody({ editor, className }: { editor: Editor; className?: string }) {
  return (
    <div className="min-h-24 flex-1 overflow-y-auto bg-[#FFFFFF] px-3 py-3 outline-white/5 dark:bg-[#202020]">
      <div
        onClick={() => editor.commands.focus()}
        className={cn('min-h-[200px] w-full', className)}
      >
        <EditorContent editor={editor} className="h-full w-full max-w-full overflow-x-auto" />
      </div>
    </div>
  );
}

export function ComposerActions({ children, className }: LayoutProps) {
  return (
    <div
      className={cn(
        'inline-flex w-full shrink-0 items-end justify-between self-stretch rounded-b-2xl bg-[#FFFFFF] px-3 py-3 outline-white/5 dark:bg-[#202020]',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function FormattingButton({ open, toggle }: { open: boolean; toggle: () => void }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Formatting options"
            aria-pressed={open}
            onClick={toggle}
            className="h-auto w-auto rounded border bg-background p-1.5 hover:bg-gray-50 dark:hover:bg-[#404040] aria-pressed:bg-muted"
          >
            <Type className="h-4 w-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Formatting options</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

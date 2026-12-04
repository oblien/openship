import { useId, useState } from 'react';
import { MailIcon } from '@/components/icons/mail-icons';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { senderDisplayNameSchema } from '@zero/server/schemas';
import { m } from '@/paraglide/messages';

type Props = {
  email: string;
  defaultName: string;
  override?: string;
  onChange: (value: string | null) => void;
};

export function ComposerSender({ email, defaultName, override, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const name = override ?? defaultName;
  const preview = name.trim() ? `${name.trim()} <${email}>` : email;
  const validation = senderDisplayNameSchema.safeParse(name);

  return (
    <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-sm">
      <span className="text-muted-foreground">{m['pages.settings.general.fromLabel']()}</span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" aria-label={`Edit sender name, ${preview}`}
            className="flex min-w-0 items-center gap-2 rounded text-left hover:text-foreground focus-visible:outline-offset-2">
            <span className="truncate">{preview}</span>
            <MailIcon name="pen" className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent data-sender-editor="" align="start" sideOffset={8} className="z-[100] w-80 max-w-[calc(100vw-2rem)] space-y-3 rounded-xl p-4">
          <label htmlFor={id} className="text-sm font-medium">Sender name for this email</label>
          <Input id={id} value={name} maxLength={128} autoComplete="off"
            placeholder="Your name" aria-invalid={!validation.success}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                if (validation.success) setOpen(false);
              }
            }} />
          <div aria-live="polite" className="space-y-1 text-sm">
            <p className="text-xs text-muted-foreground">Recipients will see</p>
            <p className="break-words [overflow-wrap:anywhere]">{preview}</p>
            {!validation.success && <p className="text-destructive">{validation.error.issues[0].message}</p>}
          </div>
          <div className="flex items-center justify-between gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={override === undefined}
              onClick={() => onChange(null)}>Use mailbox default</Button>
            <Button type="button" size="sm" disabled={!validation.success} onClick={() => setOpen(false)}>Done</Button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

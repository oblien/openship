import { useId, useState } from 'react';
import { MailIcon } from '@/components/icons/mail-icons';
import { MailboxAvatar } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { senderDisplayNameSchema } from '@zero/server/schemas';
import { m } from '@/paraglide/messages';

type EditableSender = {
  readOnly?: false;
  aliases: { email: string; name?: string; primary: boolean }[];
  override?: string;
  onSelectAddress: (email: string) => void;
  onChange: (value: string | null) => void;
};

type Props = {
  email: string;
  defaultName: string;
  picture?: string | null;
} & ({ readOnly: true } | EditableSender);

export function ComposerSender(props: Props) {
  const { email, defaultName, picture } = props;
  const name = props.readOnly ? defaultName : props.override ?? defaultName;
  const preview = name.trim() ? `${name.trim()} <${email}>` : email;
  const identity = (
    <>
      <MailboxAvatar account={{ email, name }} image={picture} className="size-5 shrink-0 rounded-full" />
      <span className="truncate">{preview}</span>
    </>
  );
  const chip = "flex min-w-0 items-center gap-1.5 rounded-full border px-2 py-1 text-sm text-black dark:text-white";
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-[#E7E7E7] px-3 py-2 dark:border-[#252525]">
      <span className="text-sm font-medium text-muted-foreground dark:text-[#8C8C8C]">
        {m['pages.settings.general.fromLabel']()}:
      </span>
      {props.readOnly ? <span className={chip} title={preview}>{identity}</span> : (
        <SenderEditor {...props} name={name} preview={preview} triggerClass={chip}>{identity}</SenderEditor>
      )}
    </div>
  );
}

function SenderEditor({ email, name, aliases, override, onSelectAddress, onChange, preview, triggerClass, children }:
  EditableSender & { email: string; name: string; preview: string; triggerClass: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const validation = senderDisplayNameSchema.safeParse(name);

  return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" aria-label={`Edit sender name, ${preview}`}
            className={triggerClass + " hover:underline focus-visible:ring-2 focus-visible:ring-ring"}>
            {children}
            <MailIcon name="pen" className="size-4 shrink-0 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent data-sender-editor="" aria-label="Edit sender" align="start" sideOffset={6} collisionPadding={12}
          className="z-[100] w-80 max-w-[calc(100vw-1.5rem)] rounded-lg p-0 shadow-lg dark:bg-[#202020]">
          <div className="space-y-3 p-3">
            {aliases.length > 1 && (
              <Select value={email} onValueChange={onSelectAddress}>
                <SelectTrigger aria-label="Sending address" className="h-8 text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="z-[110]">
                  {aliases.map((alias) => (
                    <SelectItem key={alias.email} value={alias.email}>
                      {alias.email}{alias.primary && ' · Primary'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <div className="space-y-1.5">
              <label htmlFor={id} className="text-sm font-medium">Sender name for this email</label>
              <Input id={id} value={name} maxLength={128} autoComplete="off" className="h-8 text-sm"
                placeholder="Your name" aria-invalid={!validation.success}
                aria-describedby={!validation.success ? `${id}-error` : undefined}
                onChange={(event) => onChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    if (validation.success) setOpen(false);
                  }
                }} />
              {!validation.success && <p id={`${id}-error`} className="text-xs text-destructive">{validation.error.issues[0].message}</p>}
            </div>
            <div aria-live="polite" className="space-y-0.5">
              <p className="text-xs text-muted-foreground">Recipients will see</p>
              <p className="text-sm [overflow-wrap:anywhere]">{preview}</p>
            </div>
          </div>
          <div className="flex items-center justify-between border-t px-2 py-1.5">
            <Button type="button" variant="ghost" size="xs" disabled={override === undefined}
              onClick={() => onChange(null)}>Use mailbox default</Button>
            <Button type="button" size="xs" disabled={!validation.success} onClick={() => setOpen(false)}>Done</Button>
          </div>
        </PopoverContent>
      </Popover>
  );
}

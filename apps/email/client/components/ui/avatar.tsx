import { Avatar as AvatarPrimitive } from 'radix-ui';
import { cn } from '@/lib/utils';
import * as React from 'react';

const Avatar = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Root>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Root
    ref={ref}
    className={cn('relative flex h-10 w-10 shrink-0 overflow-hidden rounded-md', className)}
    {...props}
  />
));
Avatar.displayName = AvatarPrimitive.Root.displayName;

const AvatarImage = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Image>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Image>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Image
    ref={ref}
    className={cn('aspect-square h-full w-full', className)}
    {...props}
  />
));
AvatarImage.displayName = AvatarPrimitive.Image.displayName;

const AvatarFallback = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Fallback>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Fallback>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Fallback
    ref={ref}
    className={cn('bg-muted flex h-full w-full items-center justify-center rounded-md', className)}
    {...props}
  />
));
AvatarFallback.displayName = AvatarPrimitive.Fallback.displayName;

export { Avatar, AvatarImage, AvatarFallback };

// Keep the same tint across the sidebar, account menu and composer, even
// when the sender changes their display name. No external avatar service.
const mailboxTints = [
  'bg-[#afcec5] text-[#193c34]',
  'bg-[#c8d9ab] text-[#283919]',
  'bg-[#c9cdd6] text-[#222530]',
  'bg-[#e2c4ac] text-[#4c3021]',
  'bg-[#bccce6] text-[#223452]',
  'bg-[#d6c5de] text-[#40274c]',
];

function initials(value: string) {
  return value.normalize().split(/[\s._-]+/u).flatMap((word) => word.match(/[\p{L}\p{N}]\p{M}*/u) ?? []);
}

export function mailboxInitials(email: string, name?: string | null) {
  const words = name && !name.includes('@') ? initials(name) : [];
  const parts = words.length ? words : initials(email.split(/[+@]/, 1)[0]);
  return (parts.length > 1 ? parts[0] + parts.at(-1) : parts[0] || '@').toUpperCase();
}

export function MailboxAvatar({
  account,
  className,
  image,
}: {
  account: { email: string; name?: string | null; picture?: string | null };
  className?: string;
  image?: string | null;
}) {
  const label = account.name?.trim() || account.email;
  const letters = mailboxInitials(account.email, account.name);
  const src = account.picture || image;
  const color = Array.from(account.email.toLowerCase()).reduce((n, ch) => n + ch.charCodeAt(0), 0);
  return (
    <Avatar className={className}>
      {src && <AvatarImage className="object-cover" src={src} alt={label} />}
      <AvatarFallback
        role="img"
        aria-label={label}
        className={cn(
          '@container select-none rounded-[inherit] bg-linear-to-br from-white/55 via-white/10 to-black/5 inset-ring inset-ring-black/5 dark:inset-ring-white/10',
          mailboxTints[color % mailboxTints.length],
        )}
      >
        <span
          aria-hidden="true"
          dir="auto"
          className={cn(
            'font-semibold leading-none tracking-tight',
            letters.length === 1 ? 'text-[length:50cqi]' : 'text-[length:max(9px,40cqi)]',
          )}
        >
          {letters}
        </span>
      </AvatarFallback>
    </Avatar>
  );
}

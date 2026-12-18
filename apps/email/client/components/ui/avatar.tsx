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

// Local artwork keeps mailbox addresses out of third-party avatar services.
const avatarColors = ['#395dcf', '#087a84', '#8350c5', '#d16142', '#36705e', '#ba4671'];

export function MailboxAvatar({
  account,
  className,
  image,
}: {
  account: { email: string; name?: string | null; picture?: string | null };
  className?: string;
  image?: string | null;
}) {
  const label = account.name || account.email;
  const src = account.picture || image;
  const color = Array.from(account.email.toLowerCase()).reduce((n, ch) => n + ch.charCodeAt(0), 0);
  return (
    <Avatar className={className}>
      {src && <AvatarImage className="object-cover" src={src} alt={label} />}
      <AvatarFallback
        role="img"
        aria-label={label}
        className="rounded-[inherit]"
        style={{
          backgroundColor: avatarColors[color % avatarColors.length],
          backgroundImage:
            'radial-gradient(at 25% 0%, #ffffff88, transparent 75%), linear-gradient(145deg, transparent 60%, #17123233)',
        }}
      >
        <svg viewBox="0 0 40 40" fill="white" className="size-full" aria-hidden="true">
          <circle cx="20" cy="15.5" r="7.4" fillOpacity=".96" />
          <path d="M4 41a16 15.5 0 0 1 32 0Z" fillOpacity=".88" />
        </svg>
      </AvatarFallback>
    </Avatar>
  );
}

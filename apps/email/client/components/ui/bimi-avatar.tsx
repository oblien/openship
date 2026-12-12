import { Avatar, AvatarFallback, AvatarImage } from './avatar';
import { useTRPC } from '@/providers/query-provider';
import { useQuery } from '@tanstack/react-query';
import { getEmailLogo } from '@/lib/utils';
import DOMPurify from 'dompurify';

export function senderInitial(name?: string, email?: string) {
  const firstLetterOrDigit = /[\p{L}\p{N}]\p{M}*/u;
  const initial = name?.match(firstLetterOrDigit) ?? email?.match(firstLetterOrDigit);
  return initial?.[0].normalize('NFC').toUpperCase() ?? '?';
}

interface BimiAvatarProps {
  email?: string;
  name?: string;
  className?: string;
  fallbackClassName?: string;
  onImageError?: (e: React.SyntheticEvent<HTMLImageElement>) => void;
}

export const BimiAvatar = ({
  email,
  name,
  className = 'h-8 w-8 rounded-full border dark:border-none',
  fallbackClassName = 'rounded-full bg-[#FFFFFF] font-bold text-[#9F9F9F] dark:bg-[#373737]',
  onImageError,
}: BimiAvatarProps) => {
  const trpc = useTRPC();
  const { data: bimiData } = useQuery({
    ...trpc.bimi.getByEmail.queryOptions({ email: email || '' }),
    enabled: !!email,
    staleTime: 1000 * 60 * 60 * 24,
    gcTime: 1000 * 60 * 60 * 24 * 7,
  });
  const svg = email && bimiData?.logo?.svgContent;
  const image = email && getEmailLogo(email);

  return (
    <Avatar className={className}>
      {svg ? (
        <span
          className="flex h-full w-full items-center justify-center overflow-hidden rounded-full bg-white dark:bg-[#373737]"
          dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(svg) }}
        />
      ) : (
        <>
          {image && (
            <AvatarImage
              className="rounded-full bg-[#FFFFFF] dark:bg-[#373737]"
              src={image}
              alt={name || email}
              onError={onImageError}
            />
          )}
          <AvatarFallback className={fallbackClassName}>
            {senderInitial(name, email)}
          </AvatarFallback>
        </>
      )}
    </Avatar>
  );
};

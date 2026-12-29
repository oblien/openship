import { useQueryState } from 'nuqs';
import { EmptyStateIcon } from '@/components/icons/empty-state-svg';
import { Mail } from '@/components/icons/icons';

export function EmptyReader({
  title = "It's empty here",
  description = 'Choose an email to view details',
}: {
  title?: string;
  description?: string;
}) {
  const [, setIsComposeOpen] = useQueryState('isComposeOpen');
  return (
    <div className="flex h-full flex-col items-center justify-center px-6 text-center">
      <EmptyStateIcon width={200} height={200} />
      <p className="mt-6 text-lg">{title}</p>
      <p className="text-muted-foreground dark:text-white/50">{description}</p>
      <button
        type="button"
        onClick={() => void setIsComposeOpen('true')}
        className="mt-4 inline-flex h-7 cursor-pointer items-center justify-center gap-2 rounded-lg border bg-white px-2.5 text-sm transition-colors hover:bg-gray-100 dark:border-none dark:bg-[#313131] dark:hover:bg-[#404040]"
      >
        <Mail className="size-3.5 fill-[#959595]" />
        Send email
      </button>
    </div>
  );
}

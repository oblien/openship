import type { Sender } from "@/types";

interface RecipientDetailsProps {
  label: string;
  recipients?: Sender[] | string | null;
}

export function RecipientDetails({ label, recipients }: RecipientDetailsProps) {
  // The IMAP driver already supplies bare addresses, including the Reply-To list.
  const text =
    typeof recipients === "string"
      ? recipients
      : recipients?.map((recipient) => recipient.email).join(", ");
  if (!text) return null;

  return (
    <div className="flex">
      <span className="w-24 shrink-0 text-end text-nowrap text-gray-500">{label}:</span>
      <span dir="ltr" className="text-muted-foreground ml-3 min-w-0 break-words">
        {text}
      </span>
    </div>
  );
}

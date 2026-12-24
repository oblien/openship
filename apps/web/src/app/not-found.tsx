import { NextIntlClientProvider } from "next-intl";
import { NotFoundContent } from "@/components/not-found-content";
import { clientMessages } from "@/i18n/client-messages";
import messages from "@/i18n/messages/en.json";

export default function NotFound() {
  return (
    <NextIntlClientProvider locale="en" messages={clientMessages(messages)} timeZone="UTC">
      <NotFoundContent />
    </NextIntlClientProvider>
  );
}

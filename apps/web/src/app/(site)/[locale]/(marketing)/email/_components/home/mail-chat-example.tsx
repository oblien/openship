import Image from "next/image";
import { PreviewTabs } from "@/components/marketing/preview-tabs";
import { useCopy } from "@/i18n/use-copy";

const participants = ["Alex", "Ali", "Sarah"];

const examples = [
  {
    value: "summary",
    label: "Summarize a thread",
    icon: "list",
    prompt: "What did we agree on in the design review?",
    result:
      "Keep the new categories and move quick actions to the toolbar. Ali will share the updated preview by Friday.",
  },
  {
    value: "search",
    label: "Find a message",
    icon: "search",
    prompt: "Find the thread about our design review.",
    result:
      "I found six messages in “Design review feedback”. Sarah’s last reply confirms the new toolbar layout.",
  },
  {
    value: "draft",
    label: "Draft a reply",
    icon: "edit",
    prompt: "Draft a reply asking for a link to the preview.",
    result:
      "Hi Ali, could you share the preview link when it’s ready? I’d like to try the new toolbar on mobile.",
  },
  {
    value: "follow-up",
    label: "Prepare a follow-up",
    icon: "clock",
    prompt: "Prepare a follow-up for tomorrow morning.",
    result:
      "Hi Ali, are we still on track for Friday? Let me know if you need a hand testing the toolbar.",
  },
] as const;

export function MailChatExample() {
  const copy = useCopy();
  return (
    <section
      id="mail-assistant"
      aria-labelledby="mail-assistant-title"
      className="mail-wide-section mail-split"
    >
      <div className="mail-split-copy">
        <h2 id="mail-assistant-title" className="mail-heading mail-delivery-title">
          {copy("Ask your inbox.")}
          <span>{copy("Get the short version.")}</span>
        </h2>
        <p>
          {copy(
            "Connect your AI provider to a dedicated or self-hosted mail server. Find a message, catch up on a thread or draft your next reply.",
          )}
        </p>
        <PreviewTabs
          name="mail-assistant-example"
          legend={copy("Try a question about the design review.")}
          options={examples.map(({ value, label, icon }) => ({
            value,
            label: copy(label),
            icon,
            controls: `mail-example-${value}`,
          }))}
        />
      </div>
      <div className="mail-conversation">
        <div className="mail-thread">
          <div className="mail-avatars" dir="ltr">
            {participants.map((name) => (
              <Image
                key={name}
                src={`/mail-preview/${name.toLowerCase()}.webp`}
                alt=""
                width={46}
                height={46}
                unoptimized
              />
            ))}
          </div>
          <div>
            <h3>{copy("Re: Design review feedback")}</h3>
            <p dir="ltr">{participants.join(", ")}</p>
          </div>
        </div>
        <div aria-live="polite" aria-atomic="true">
          {examples.map(({ value, prompt, result }) => (
            <div className="mail-exchange" key={value} id={`mail-example-${value}`}>
              <p>{copy(prompt)}</p>
              <div className="mail-answer">
                <strong>
                  <Image
                    src="/provider-logos/openai.png"
                    alt=""
                    width={24}
                    height={24}
                    unoptimized
                  />
                  OpenAI
                </strong>
                <p>{copy(result)}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

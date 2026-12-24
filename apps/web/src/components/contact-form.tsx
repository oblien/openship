"use client";
import { useCopy } from "@/i18n/use-copy";

import { reportCaughtError } from "@repo/core/diagnostics";

import { useState, useRef, useEffect, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { CLOUD_API_URL } from "@repo/core";
import Script from "next/script";
import { Icon } from "@repo/ui/icons";
import "./contact-form.css";
import { CloudSupportReceiptSchema, parseInput, type CloudSupportReceipt } from "@repo/contracts";

type FieldProps = {
  label: string;
  id: string;
  required?: boolean;
  children: React.ReactNode;
};

function Field({ label, id, required, children }: FieldProps) {
  const copy = useCopy();

  return (
    <div>
      <label
        htmlFor={id}
        className="block text-sm font-medium mb-2"
        style={{ color: "var(--th-text-body)" }}
      >
        {copy(label)}
        {required && <span style={{ color: "var(--th-clr-terra)" }}> *</span>}
      </label>
      {children}
    </div>
  );
}

declare global {
  interface Window {
    turnstile?: {
      render: (
        element: HTMLElement,
        options: {
          sitekey: string;
          action: string;
          callback: (token: string) => void;
          "expired-callback": () => void;
          "error-callback": () => void;
        },
      ) => string;
      reset: (id: string) => void;
      remove: (id: string) => void;
    };
  }
}

export function ContactForm({ siteKey }: { siteKey: string }) {
  const copy = useCopy();

  const [ready, setReady] = useState(false);
  const [token, setToken] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "success" | "error">("idle");
  const showForm = status !== "success";
  const challenge = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  useEffect(() => {
    if (!showForm || !ready || !siteKey || !challenge.current || !window.turnstile) return;
    const turnstile = window.turnstile;
    let active = true;
    const updateToken = (value: string) => {
      if (active) setToken(value);
    };
    const widgetId = turnstile.render(challenge.current, {
      sitekey: siteKey,
      action: "contact",
      callback: updateToken,
      "expired-callback": () => updateToken(""),
      "error-callback": () => updateToken(""),
    });
    widget.current = widgetId;
    return () => {
      active = false;
      turnstile.remove(widgetId);
      widget.current = null;
      setToken("");
    };
  }, [ready, siteKey, showForm]);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const query = useSearchParams();
  const mailQuote = query.get("topic") === "mail";
  const [subject, setSubject] = useState(mailQuote ? copy("OpenShip Mail quote") : "");
  const [message, setMessage] = useState(mailQuote ? query.get("configuration")?.slice(0, 600) ?? "" : "");
  const [errorText, setErrorText] = useState("");
  const [receipt, setReceipt] = useState<CloudSupportReceipt | null>(null);
  const attempt = useRef<{ content: string; requestId: string } | null>(null);
  const sending = useRef(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setStatus("sending");
    setErrorText("");

    try {
      const payload = {
        name: name.trim(),
        email: email.trim(),
        subject: subject.trim(),
        message: message.trim(),
        source: "contact",
      };
      const content = JSON.stringify(payload);
      if (attempt.current?.content !== content)
        attempt.current = { content, requestId: crypto.randomUUID() };
      const res = await fetch(`${CLOUD_API_URL.replace(/\/$/, "")}/api/cloud/support`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...payload,
          requestId: attempt.current.requestId,
          turnstileToken: token,
        }),
        credentials: "omit",
        signal: AbortSignal.timeout(20_000),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Something went wrong.");
      }
      setReceipt(parseInput(CloudSupportReceiptSchema, data));
      setStatus("success");
      setName("");
      setEmail("");
      setSubject("");
      setMessage("");
      attempt.current = null;
    } catch (err) {
      reportCaughtError(err, "web/components/contact-form");
      setStatus("error");
      setErrorText(
        err instanceof Error && err.name !== "TimeoutError" && err.name !== "TypeError"
          ? err.message
          : "Couldn't confirm your request was saved. Your message is still here. Please retry.",
      );
    } finally {
      sending.current = false;
      setToken("");
      if (widget.current) window.turnstile?.reset(widget.current);
    }
  }

  if (status === "success") {
    return (
      <div role="status" className="contact-receipt">
        <span className="contact-receipt-icon" aria-hidden="true">
          <Icon name="check" size={24} />
        </span>
        <h2>{copy("Request received")}</h2>
        <p>{copy("Your request is saved for the OpenShip team. We’ll reply by email.")}</p>
        <p>
          {copy("Reference: ")}
          <strong>{copy(receipt?.id)}</strong>
        </p>
        <p>{copy("Keep this reference. You can reply to the team’s email with more details.")}</p>
        <button type="button" className="contact-again" onClick={() => setStatus("idle")}>
          {copy("Send another message")}
        </button>
      </div>
    );
  }

  return (
    <form className="contact-form" onSubmit={handleSubmit}>
      <Script
        src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
        strategy="afterInteractive"
        onReady={() => setReady(true)}
        onError={() => {
          setErrorText("Couldn't load the bot check. Please reload and try again.");
          setStatus("error");
        }}
      />
      <Field label={copy("Name")} id="contact-name" required>
        <input
          id="contact-name"
          maxLength={120}
          autoComplete="name"
          disabled={status === "sending"}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          placeholder={copy("Your name")}
        />
      </Field>
      <Field label={copy("Email")} id="contact-email" required>
        <input
          id="contact-email"
          maxLength={254}
          autoComplete="email"
          disabled={status === "sending"}
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          placeholder={copy("you@example.com")}
        />
      </Field>
      <Field label={copy("Subject")} id="contact-subject" required>
        <input
          id="contact-subject"
          maxLength={200}
          disabled={status === "sending"}
          type="text"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          required
          placeholder={copy("How can we help?")}
        />
      </Field>
      <Field label={copy("Message")} id="contact-message" required>
        <textarea
          id="contact-message"
          maxLength={12_000}
          disabled={status === "sending"}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          required
          placeholder={copy("Tell us more about your question or issue…")}
        />
      </Field>
      {status === "error" && (
        <p role="alert" className="contact-error">
          {copy(errorText)}
        </p>
      )}
      <p className="contact-form-note">
        {copy(
          "Include the project or deployment reference and the error you see. Please leave out passwords, tokens, and payment card details.",
        )}
      </p>
      <div ref={challenge} aria-label={copy("Bot verification")} />
      {!siteKey && (
        <p role="alert" className="contact-error">
          {copy("Contact is temporarily unavailable. Please try again later.")}
        </p>
      )}
      <button type="submit" className="contact-submit" disabled={status === "sending" || !token}>
        {status === "sending" ? copy("Sending…") : copy("Send message")}
      </button>
    </form>
  );
}

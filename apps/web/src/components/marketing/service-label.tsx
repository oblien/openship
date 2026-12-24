import type { CSSProperties } from "react";
import type { Service } from "@/lib/cloud-providers";
import { useCopy } from "@/i18n/use-copy";

export function ServiceLabel({ service }: { service: Service }) {
  const copy = useCopy();
  const { name, detail, icon } = service;
  return (
    <>
      <span
        className="cloud-symbol"
        style={{ "--symbol": `url("${icon}")` } as CSSProperties}
        aria-hidden="true"
      />
      <span>
        <strong>{name}</strong>
        <small dir="auto">{copy(detail)}</small>
      </span>
    </>
  );
}

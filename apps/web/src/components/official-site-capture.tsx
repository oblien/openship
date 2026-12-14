"use client";

import Script from "next/script";
import { useSyncExternalStore } from "react";

// The origin is fixed for the document lifetime. Static HTML is shared by mirrors.
const subscribe = () => () => {};

export function allowsBrowserCapture(origin: string) {
  return origin === "https://openship.io" || origin === "https://www.openship.io";
}

export function OfficialSiteCapture() {
  const origin = useSyncExternalStore(
    subscribe,
    () => window.location.origin,
    () => "",
  );
  if (!allowsBrowserCapture(origin)) return null;
  return (
    <Script
      defer
      strategy="afterInteractive"
      src="https://app.bytesmap.com/bytesmap-events.js"
      data-endpoint="https://events-4ca1297582bb24dea484ae55.preview.oblien.com"
      data-dataset="5ddf8efd-4530-42bd-b3df-a67e60737157"
      data-key="bmap_event_0DcRFUMizLLvcpTx24hp9SSY7yObQzMnAl2zXseAgVs"
    />
  );
}

import Script from "next/script";

export function LocalBrowserCapture() {
  const dataset = process.env.BYTESMAP_LOCAL_CAPTURE_DATASET;
  const key = process.env.BYTESMAP_LOCAL_CAPTURE_KEY;
  if (process.env.NODE_ENV !== "development" || !dataset || !key) return null;

  return (
    <Script
      defer
      strategy="afterInteractive"
      src="http://localhost:3077/bytesmap-events.js"
      data-endpoint="http://localhost:4317"
      data-dataset={dataset}
      data-key={key}
      data-replay="true"
      data-allow-plaintext-loopback="true"
    />
  );
}

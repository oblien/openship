import Script from "next/script";

export function BrowserCapture() {
  if (process.env.NODE_ENV === "production") {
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

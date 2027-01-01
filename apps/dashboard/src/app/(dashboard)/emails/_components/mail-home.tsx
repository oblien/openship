"use client";

import dynamic from "next/dynamic";

/**
 * The mail console as the dashboard home. Only Openship Mail renders it at `/`, so it
 * is a separate chunk that the platform home does not download. The split must be in a
 * Client Component: Next.js bundles a Client Component with the page when a Server
 * Component imports it, even through `dynamic()`.
 */
export const MailHome = dynamic(() =>
  import("./mail-console").then((module) => module.MailConsole),
);

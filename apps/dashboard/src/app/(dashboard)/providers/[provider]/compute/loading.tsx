"use client";

import { useParams } from "next/navigation";
import { VM_COMPUTE_PROVIDERS } from "@repo/core";
import { ServerSetupSkeleton } from "@/components/servers/ServerSetupSkeleton";

export default function Loading() {
  const { provider } = useParams<{ provider: string }>();
  const vm = VM_COMPUTE_PROVIDERS.some((id) => id === provider);
  return <ServerSetupSkeleton sidebar={vm} />;
}

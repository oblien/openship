import type { VmComputeProvider } from "@repo/core";
import type { IconName } from "@repo/ui/icons";

export const workloadIcons = {
  all: "grid",
  general: "server",
  burstable: "gauge",
  compute: "cpu",
  memory: "memory",
  storage: "hard-drive",
  accelerated: "bolt",
  other: "layers",
} as const satisfies Record<string, IconName>;
export type SizeWorkload = keyof typeof workloadIcons;
export const sizeWorkloads = Object.keys(workloadIcons) as SizeWorkload[];
type SeriesWorkloads = Readonly<Record<string, Exclude<SizeWorkload, "all"> | undefined>>;

// Provider series identify a workload independently of generation and hardware size.
// https://docs.aws.amazon.com/ec2/latest/instancetypes/instance-type-names.html
// https://learn.microsoft.com/azure/virtual-machines/sizes/overview
export const machineSizePresentation: Record<
  VmComputeProvider,
  {
    seriesPattern: RegExp;
    workloads: SeriesWorkloads;
    defaultIcon: string;
  }
> = {
  aws: {
    defaultIcon: "aws-ec2-instance.svg",
    seriesPattern: /^([a-z]+)[\d-]/i,
    workloads: {
      a: "general",
      m: "general",
      t: "burstable",
      c: "compute",
      hpc: "compute",
      r: "memory",
      u: "memory",
      x: "memory",
      z: "memory",
      d: "storage",
      h: "storage",
      i: "storage",
      im: "storage",
      is: "storage",
      dl: "accelerated",
      f: "accelerated",
      g: "accelerated",
      gr: "accelerated",
      inf: "accelerated",
      p: "accelerated",
      trn: "accelerated",
      vt: "accelerated",
    },
  },
  gcp: {
    defaultIcon: "gcp.png",
    seriesPattern: /^([a-z]+)\d/i,
    workloads: { e: "general", n: "general", c: "compute", m: "memory" },
  },
  azure: {
    defaultIcon: "azure-virtual-machine.svg",
    seriesPattern: /^(?:standard|basic)_([a-z]+)\d/i,
    workloads: {
      a: "general",
      b: "burstable",
      d: "general",
      dc: "general",
      ds: "general",
      f: "compute",
      fx: "compute",
      h: "compute",
      hb: "compute",
      hc: "compute",
      hx: "compute",
      e: "memory",
      eb: "memory",
      ec: "memory",
      g: "memory",
      gs: "memory",
      m: "memory",
      l: "storage",
      la: "storage",
      nc: "accelerated",
      ncc: "accelerated",
      nd: "accelerated",
      ng: "accelerated",
      np: "accelerated",
      nv: "accelerated",
    },
  },
};

export function machineSizeWorkload(provider: VmComputeProvider, id: string) {
  const { seriesPattern, workloads } = machineSizePresentation[provider];
  const series = seriesPattern.exec(id)?.[1].toLowerCase();
  return series && Object.hasOwn(workloads, series) ? (workloads[series] ?? "other") : "other";
}

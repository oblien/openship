import type { VmComputeProvider } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import {
  machineSizePresentation,
  machineSizeWorkload,
  workloadIcons,
} from "./machine-size-workloads";

// Exact symbol IDs in the bundled AWS architecture artwork. Suffixes such as
// "i", "a" and "-flex" identify different hardware and must not be discarded.
const awsFamilyMarks = new Set(
  "a1 c4 c5 c5a c5ad c5d c5n c6a c6g c6gd c6gn c6i c6in c7g c7gn d2 d3 d3en dl1 f1 g3 g4ad g4dn g5 g5g h1 hpc6a hpc6id i2 i3 i3en i4i im4gn inf1 inf2 is4gen m4 m5 m5a m5d m5dn m5n m5zn m6a m6g m6gd m6i m6idn m6in p2 p3 p3dn p4 p4d p4de r4 r5 r5a r5ad r5b r5d r5gd r5n r6a r6g r6i r6idn r6in r7iz t2 t3 t3a t4g trn1 vt1 x1 x1e x2gd x2idn x2iedn x2iezn z1d".split(
    " ",
  ),
);

export function MachineResourceLogo({
  provider,
  sizeId,
  className,
}: {
  provider: VmComputeProvider;
  sizeId?: string;
  className: string;
}) {
  const sizing = "shrink-0 " + className;
  if (provider === "aws") {
    const family = sizeId?.match(/^([a-z][a-z0-9-]*)\.[a-z0-9-]+$/i)?.[1].toLowerCase();
    if (family && awsFamilyMarks.has(family)) {
      return (
        <svg aria-hidden="true" focusable="false" viewBox="0 0 48 48" className={sizing}>
          <use href={"/provider-logos/aws-ec2-families.svg#" + family} />
        </svg>
      );
    }
    if (family && /^[a-z0-9]{1,5}(?:-[a-z0-9]{1,5})?$/.test(family)) {
      return (
        <span
          aria-hidden="true"
          dir="ltr"
          className={
            sizing +
            " inline-flex flex-col items-center justify-center rounded-md bg-muted font-mono font-semibold uppercase leading-none text-muted-foreground"
          }
        >
          {family.split("-").map((part, index) => (
            <span key={index} className={part.length > 4 ? "text-[8px]" : "text-[10px]"}>
              {part}
            </span>
          ))}
        </span>
      );
    }
  } else if (sizeId) {
    const workload = machineSizeWorkload(provider, sizeId);
    if (workload !== "other")
      return (
        <Icon
          name={workloadIcons[workload]}
          aria-hidden
          className={sizing + " text-muted-foreground"}
        />
      );
  }
  const asset = machineSizePresentation[provider].defaultIcon;
  return (
    <img
      src={"/provider-logos/" + asset}
      width={32}
      height={32}
      alt=""
      decoding="async"
      className={sizing}
    />
  );
}

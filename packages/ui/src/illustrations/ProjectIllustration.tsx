"use client";

import { projectArtwork } from "./capabilities";
import { IllustrationFrame, type IllustrationFrameProps } from "./IllustrationFrame";

export interface ProjectIllustrationProps extends Omit<IllustrationFrameProps, "artwork"> {
  kind: keyof typeof projectArtwork;
}

export function ProjectIllustration({ kind, ...props }: ProjectIllustrationProps) {
  return (
    <IllustrationFrame
      artwork={projectArtwork[kind]}
      data-illustration={`project-${kind}`}
      width={24}
      height={24}
      {...props}
    />
  );
}

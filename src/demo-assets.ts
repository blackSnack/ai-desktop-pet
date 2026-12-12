import type { ActionAssets } from "./runtime.ts";

export const demoAssets = {
  idle: { frames: ["/demo/idle.svg"], fps: 1, loop: true },
  walk: { frames: ["/demo/walk-a.svg", "/demo/walk-b.svg"], fps: 8, loop: true },
  petted: { frames: ["/demo/petted.svg"], fps: 2, loop: false },
  lifted: { frames: ["/demo/lifted.svg"], fps: 1, loop: true },
  landed: { frames: ["/demo/landed.svg"], fps: 4, loop: false }
} satisfies ActionAssets;

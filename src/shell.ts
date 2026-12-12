import { getCurrentWindow } from "@tauri-apps/api/window";
import { Runtime } from "./runtime.ts";
import type { ActionAssets, Point, Pose } from "./runtime.ts";
import { createDemoBridge } from "./wizard-demo.ts";
import { mountWizard } from "./wizard-ui.ts";

const assets = {
  idle: { frames: ["/demo/idle.svg"], fps: 1, loop: true },
  walk: { frames: ["/demo/walk-a.svg", "/demo/walk-b.svg"], fps: 8, loop: true },
  petted: { frames: ["/demo/petted.svg"], fps: 2, loop: false },
  lifted: { frames: ["/demo/lifted.svg"], fps: 1, loop: true },
  landed: { frames: ["/demo/landed.svg"], fps: 4, loop: false }
} satisfies ActionAssets;
const labels: Record<Pose, string> = { idle: "待机", walk: "跟随", petted: "摸头", lifted: "拎起", landed: "落地" };
const stage = document.querySelector<HTMLCanvasElement>("#stage")!;
const ctx = stage.getContext("2d")!;
const pose = document.querySelector<HTMLOutputElement>("#pose")!;
const follow = document.querySelector<HTMLButtonElement>("#follow")!;
const close = document.querySelector<HTMLButtonElement>("#close")!;
const frames = new Map<string, HTMLImageElement>();
for (const clip of Object.values(assets)) for (const uri of clip.frames) {
  const image = new Image();
  image.src = uri;
  frames.set(uri, image);
}
const halfWidth = 48, halfHeight = 37;
const bounds = () => ({ width: stage.clientWidth, height: stage.clientHeight, halfWidth, halfHeight });
let runtime = new Runtime(assets, bounds(), { x: stage.clientWidth / 2, y: stage.clientHeight - halfHeight });
let dpr = 1;
let lastDraw = "";
function resize() {
  dpr = Math.min(3, window.devicePixelRatio || 1);
  stage.width = Math.round(stage.clientWidth * dpr);
  stage.height = Math.round(stage.clientHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  runtime.resize(bounds());
  lastDraw = "";
}
new ResizeObserver(resize).observe(stage);
window.addEventListener("resize", resize);
resize();

function point(e: PointerEvent): Point {
  const rect = stage.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

stage.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !runtime.press(e.pointerId, point(e))) return;
  stage.setPointerCapture(e.pointerId);
});
stage.addEventListener("pointermove", (e) => runtime.move(e.pointerId, point(e)));
stage.addEventListener("pointerleave", () => runtime.setCursor(null));
stage.addEventListener("pointerup", (e) => runtime.release(e.pointerId, point(e)));
stage.addEventListener("pointercancel", (e) => runtime.cancel(e.pointerId));
stage.addEventListener("lostpointercapture", (e) => runtime.cancel(e.pointerId));
follow.addEventListener("click", () => {
  const on = follow.getAttribute("aria-pressed") !== "true";
  follow.setAttribute("aria-pressed", String(on));
  runtime.setFollowing(on);
});
const inTauri = "__TAURI_INTERNALS__" in window;
close.disabled = !inTauri;
if (inTauri) {
  const nativeWindow = getCurrentWindow();
  close.addEventListener("click", () => void nativeWindow.close().catch(console.error));
  document.querySelector("header span")!.addEventListener("pointerdown", (e) => {
    if ((e as PointerEvent).button === 0) void nativeWindow.startDragging().catch(console.error);
  });
}
mountWizard(createDemoBridge(assets), (clips) => {
  const snapshot = runtime.snapshot();
  runtime = new Runtime({ ...clips, landed: assets.landed }, bounds(), snapshot);
  runtime.setFollowing(follow.getAttribute("aria-pressed") === "true");
  lastDraw = "";
});
let last = performance.now(), oldPose: Pose = "idle";
function draw(now: number) {
  const s = runtime.tick(now - last);
  last = now;
  const image = frames.get(s.frame);
  const drawKey = `${s.frame}:${s.x}:${s.y}:${s.facing}`;
  if (drawKey !== lastDraw && image?.complete && image.naturalWidth) {
    ctx.clearRect(0, 0, stage.width / dpr, stage.height / dpr);
    ctx.save(); ctx.translate(s.x, s.y); ctx.scale(-s.facing, 1);
    ctx.drawImage(image, -halfWidth, -halfHeight, halfWidth * 2, halfHeight * 2);
    ctx.restore();
    lastDraw = drawKey;
  }
  if (s.pose !== oldPose) { pose.value = labels[s.pose]; oldPose = s.pose; }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

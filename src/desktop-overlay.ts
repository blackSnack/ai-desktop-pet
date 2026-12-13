import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { demoAssets } from "./demo-assets.ts";
import { readNativePackage } from "./native-bridge.ts";
import { OverlayPoll } from "./overlay-poll.ts";
import type { FollowFrame } from "./overlay-poll.ts";
import { Runtime } from "./runtime.ts";
import type { ActionAssets, Point } from "./runtime.ts";

interface Mode { visible: boolean; enabled: boolean; epoch: number }

if ("__TAURI_INTERNALS__" in window && getCurrentWindow().label === "pet-overlay") void mount();

async function mount() {
  const nativeWindow = getCurrentWindow();
  const canvas = document.querySelector<HTMLCanvasElement>("#overlay-stage");
  const ctx = canvas?.getContext("2d");
  if (!canvas || !ctx) return;
  const stage = canvas, surface = ctx;
  const halfWidth = 48, halfHeight = 37;
  const bounds = () => ({width: stage.clientWidth, height: stage.clientHeight, halfWidth, halfHeight});
  const start = () => ({x: stage.clientWidth / 2, y: stage.clientHeight - halfHeight - 10});
  const images = new Map<string, HTMLImageElement>();
  let clips: ActionAssets = demoAssets;
  let runtime = new Runtime(clips, bounds(), start());
  let releasePack: (() => void) | undefined;
  let mode: Mode = { visible: false, enabled: false, epoch: 0 };
  let localStop = false;
  let pageVisible = !document.hidden;
  let activePointer: number | null = null;
  let appliedReserve = false, writingReserve = false;
  let renderer = 0, last = 0, lastKey = "", movement: FollowFrame = {state: "idle"};
  let facing: -1 | 1 = 1;

  function activate(next: ActionAssets) {
    for (const clip of Object.values(next)) for (const uri of clip.frames) {
      if (!images.has(uri)) { const image = new Image(); image.src = uri; images.set(uri, image); }
    }
    const keep = new Set(Object.values(next).flatMap(clip => [...clip.frames]));
    for (const uri of images.keys()) if (!keep.has(uri)) images.delete(uri);
    clips = next;
    runtime = new Runtime(clips, bounds(), start());
    activePointer = null;
    lastKey = "";
  }
  activate(clips);
  function resize() {
    const dpr = Math.min(4, window.devicePixelRatio || 1);
    stage.width = Math.round(stage.clientWidth * dpr);
    stage.height = Math.round(stage.clientHeight * dpr);
    surface.setTransform(dpr, 0, 0, dpr, 0, 0);
    runtime.resize(bounds());
    lastKey = "";
  }
  const observer = new ResizeObserver(resize);
  observer.observe(stage);
  window.addEventListener("resize", resize);
  resize();

  const poll = new OverlayPoll({
    schedule: (callback, delay) => window.setTimeout(callback, delay),
    cancel: handle => window.clearTimeout(handle),
  }, () => invoke<FollowFrame>("tick_desktop_follow", {modeEpoch: mode.epoch}), reply => {
    if (reply.state === "hold") return;
    if (reply.state === "stopped") localStop = true; // require a new explicit activation
    movement = reply;
  });

  function wantsReserve() {
    const pose = runtime.snapshot().pose;
    return activePointer !== null || pose === "petted" || pose === "lifted" || pose === "landed";
  }
  function syncMotion() {
    const reserve = wantsReserve();
    const enabled = mode.enabled && !localStop;
    poll.update(enabled, pageVisible, reserve || appliedReserve || writingReserve);
    if (!enabled || writingReserve || reserve === appliedReserve) return;
    const generation = mode.epoch;
    writingReserve = true;
    poll.update(enabled, pageVisible, true);
    void invoke<void>("set_overlay_motion_reserved", {reserved: reserve, modeEpoch: generation}).then(() => {
      if (mode.epoch === generation) appliedReserve = reserve;
    }).catch(() => {
      if (mode.epoch === generation) localStop = true;
    }).finally(() => {
      writingReserve = false;
      syncMotion();
    });
  }
  function point(e: PointerEvent): Point {
    const rect = stage.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  stage.addEventListener("pointerdown", (e) => {
    if (!mode.visible || activePointer !== null || e.button !== 0 || !runtime.press(e.pointerId, point(e))) return;
    activePointer = e.pointerId;
    syncMotion(); // stop scheduling before giving this pointer to the drag path
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener("pointermove", e => {
    if (activePointer === e.pointerId) runtime.move(e.pointerId, point(e));
  });
  stage.addEventListener("pointerup", e => {
    if (activePointer !== e.pointerId) return;
    runtime.release(e.pointerId, point(e));
    activePointer = null;
    syncMotion();
  });
  const cancel = (e: PointerEvent) => {
    if (activePointer !== e.pointerId) return;
    runtime.cancel(e.pointerId);
    activePointer = null;
    syncMotion();
  };
  stage.addEventListener("pointercancel", cancel);
  stage.addEventListener("lostpointercapture", cancel);

  function render(now: number) {
    renderer = 0;
    if (!mode.visible || !pageVisible) return;
    const current = runtime.tick(last ? now - last : 0);
    last = now;
    syncMotion();
    const walking = mode.enabled && current.pose === "idle" && !wantsReserve() && !localStop && movement.state === "move";
    if (walking && movement.state === "move" && movement.facing !== 0) facing = movement.facing;
    const walk = clips.walk;
    const frame = walking ? walk.frames[Math.floor(now * walk.fps / 1000) % walk.frames.length]! : current.frame;
    const direction = current.pose === "lifted" ? current.facing : facing;
    const key = `${frame}:${current.x}:${current.y}:${direction}`;
    const image = images.get(frame);
    if (lastKey !== key && image?.complete && image.naturalWidth) {
      surface.clearRect(0, 0, stage.clientWidth, stage.clientHeight);
      surface.save();
      surface.translate(current.x, current.y);
      surface.scale(-direction, 1);
      const scale = Math.min(halfWidth * 2 / image.naturalWidth, halfHeight * 2 / image.naturalHeight);
      const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
      surface.drawImage(image, -w / 2, halfHeight - h, w, h);
      surface.restore();
      lastKey = key;
    }
    renderer = requestAnimationFrame(render);
  }
  function updateVisibility() {
    pageVisible = !document.hidden;
    if (!pageVisible && activePointer !== null) {
      runtime.cancel(activePointer);
      activePointer = null;
    }
    syncMotion();
    if (pageVisible && mode.visible && renderer === 0) { last = 0; renderer = requestAnimationFrame(render); }
    if ((!pageVisible || !mode.visible) && renderer !== 0) { cancelAnimationFrame(renderer); renderer = 0; }
  }
  let loadRevision = 0;
  async function loadPack(epoch: number) {
    const ownRevision = ++loadRevision;
    try {
      const owned = await readNativePackage(invoke);
      if (ownRevision !== loadRevision || epoch !== mode.epoch || !mode.visible || activePointer !== null) { owned?.release(); return; }
      const previous = releasePack;
      releasePack = owned?.release;
      if (owned) activate({ ...owned.clips, landed: { frames: [owned.clips.idle.frames[0]!], fps: 4, loop: false } });
      else activate(demoAssets);
      previous?.();
    } catch { /* Keep last usable loaded assets; the management window owns errors. */ }
  }
  function apply(next: Mode) {
    if (!Number.isSafeInteger(next?.epoch) || typeof next.visible !== "boolean" || typeof next.enabled !== "boolean" || next.epoch < mode.epoch
        || (next.epoch === mode.epoch && next.enabled === mode.enabled && next.visible === mode.visible)) return;
    poll.update(false, pageVisible, true); // invalidate in-flight results from previous mode
    mode = next;
    appliedReserve = false;
    localStop = false;
    activePointer = null;
    movement = {state: "idle"};
    if (next.visible) {
      // Reset a cancelled previous session's in-window reaction.
      runtime = new Runtime(clips, bounds(), start());
      void loadPack(next.epoch);
    }
    updateVisibility();
  }

  document.addEventListener("visibilitychange", updateVisibility);
  const unlisten = await nativeWindow.listen<Mode>("pet-follow-mode", event => apply(event.payload));
  const unlistenPackage = await nativeWindow.listen("pet-package-changed", () => { if (mode.visible) void loadPack(mode.epoch); });
  window.addEventListener("pagehide", () => {
    poll.update(false, false, true);
    if (renderer) cancelAnimationFrame(renderer);
    observer.disconnect();
    releasePack?.();
    unlisten();
    unlistenPackage();
  }, {once: true});
  apply(await invoke<Mode>("desktop_follow_mode", {}));
}

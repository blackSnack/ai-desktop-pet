import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Runtime } from "./runtime.ts";
import { mountDesktopUpdater } from "./updater.ts";
import type { ActionAssets, Point, Pose } from "./runtime.ts";
import { createDemoBridge } from "./wizard-demo.ts";
import { mountWizard } from "./wizard-ui.ts";
import { applyNativeProfile, clearNativeProfile, nativeImageBridge, readNativePackage } from "./native-bridge.ts";
import type { ActionId } from "./wizard.ts";
import type { SessionProfile } from "./native-bridge.ts";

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
const demo = createDemoBridge(assets);
let sceneRevision = 0;
let releaseSaved: (() => void) | undefined;
function activateScene(clips: Pick<ActionAssets, ActionId>, label: string) {
  sceneRevision += 1;
  const snapshot = runtime.snapshot();
  const next = { ...clips, landed: { frames: [clips.idle.frames[0]!], fps: 4, loop: false } };
  const retain = new Set(Object.values(next).flatMap(clip => [...clip.frames]));
  for (const uri of frames.keys()) if (!retain.has(uri)) frames.delete(uri);
  for (const uri of retain) if (!frames.has(uri)) {
    const image = new Image();
    image.src = uri;
    frames.set(uri, image);
  }
  runtime = new Runtime(next, bounds(), snapshot);
  runtime.setFollowing(follow.getAttribute("aria-pressed") === "true");
  const sceneLabel = document.getElementById("scene-label");
  if (sceneLabel) sceneLabel.textContent = label;
  lastDraw = "";
}
const authoring = mountWizard(demo, (clips, kind, version) => {
  const old = releaseSaved;
  releaseSaved = undefined;
  activateScene(clips, kind === "gateway" && version ? "AI 桌宠 · 已保存宠物" : "AI 桌宠 · 合成演示素材");
  old?.();
});
function profileField<T extends HTMLElement>(id: string) { return document.getElementById(id) as T; }
const mode = profileField("wizard-mode");
const form = profileField<HTMLFormElement>("image-profile");
const setProfile = profileField<HTMLButtonElement>("profile-apply");
const enableDemo = profileField<HTMLButtonElement>("profile-demo");
const profileStatus = profileField("profile-status");
const credential = profileField<HTMLInputElement>("profile-key");
const loadButton = profileField<HTMLButtonElement>("wizard-load-package");
const saveStatus = profileField("wizard-save-status");
let loadingPackage = false;
if (!inTauri) loadButton.disabled = true;
async function loadPackage(explicit: boolean) {
  if (!inTauri || loadingPackage || authoring.busy()) return;
  loadingPackage = true;
  loadButton.disabled = true;
  const scene = sceneRevision;
  try {
    const saved = await readNativePackage(invoke);
    if (scene !== sceneRevision) { saved?.release(); return; }
    if (!saved) {
      if (explicit) saveStatus.textContent = "还没有本地保存的宠物";
      return;
    }
    const previous = releaseSaved;
    activateScene(saved.clips, saved.restoredPrevious ? "AI 桌宠 · 已恢复上一版" : "AI 桌宠 · 已保存宠物");
    releaseSaved = saved.release;
    previous?.();
    authoring.releaseTrial();
    saveStatus.textContent = saved.restoredPrevious ? "最新包未通过校验，已装载上一版" : "已从本地装载";
  } catch (error) {
    saveStatus.textContent = error instanceof Error ? error.message : "读取失败，未替换当前宠物";
  } finally { loadingPackage = false; loadButton.disabled = false; }
}
loadButton.addEventListener("click", () => void loadPackage(true));
if (inTauri) void loadPackage(false);
let changingProfile = false;
if (!inTauri) {
  setProfile.disabled = true;
  enableDemo.disabled = true;
  profileStatus.textContent = "浏览器预览仅支持演示；使用原生应用连接网关";
}
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (!inTauri || changingProfile || authoring.busy()) return;
  if (!profileField<HTMLInputElement>("profile-consent").checked) return;
  const protocol = profileField<HTMLSelectElement>("profile-protocol").value;
  if (protocol !== "magpie" && protocol !== "openai" && protocol !== "gemini") return;
  const profile: SessionProfile = {
    protocol,
    apiRoot: profileField<HTMLInputElement>("profile-root").value.trim(),
    model: profileField<HTMLInputElement>("profile-model").value.trim(),
    credential: credential.value || null,
    allowPrivateHttp: profileField<HTMLInputElement>("profile-http").checked
  };
  credential.value = "";
  changingProfile = true;
  try {
    await applyNativeProfile(invoke, profile);
    authoring.switchBridge(nativeImageBridge(invoke));
    profileStatus.textContent = "已应用；还没测试连接或生成";
    mode.textContent = "网关模式：点生成时才发送所选图片或已确认母版。取消只停止采用结果，上游仍可能执行或扣费。确认全部动作后，可保存到本机并在离线时重开。";
  } catch (error) {
    profileStatus.textContent = error instanceof Error ? error.message : "无法应用设置";
  } finally { profile.credential = null; changingProfile = false; }
});
enableDemo.addEventListener("click", async () => {
  if (!inTauri || changingProfile || authoring.busy()) return;
  credential.value = "";
  changingProfile = true;
  try {
    await clearNativeProfile(invoke);
    authoring.switchBridge(demo);
    profileStatus.textContent = "已清除会话网关";
    mode.textContent = "演示模式：候选和动作是内置素材，不调用网关；试播不保存到磁盘。";
  } catch (error) {
    profileStatus.textContent = error instanceof Error ? error.message : "无法清除设置";
  } finally { changingProfile = false; }
});
mountDesktopUpdater(inTauri ? invoke : undefined, () => loadingPackage || changingProfile || authoring.busy());
let last = performance.now(), oldPose: Pose = "idle";
function draw(now: number) {
  const s = runtime.tick(now - last);
  last = now;
  const image = frames.get(s.frame);
  const drawKey = `${s.frame}:${s.x}:${s.y}:${s.facing}`;
  if (drawKey !== lastDraw && image?.complete && image.naturalWidth) {
    ctx.clearRect(0, 0, stage.width / dpr, stage.height / dpr);
    ctx.save(); ctx.translate(s.x, s.y); ctx.scale(-s.facing, 1);
    const scale = Math.min(halfWidth * 2 / image.naturalWidth, halfHeight * 2 / image.naturalHeight);
    const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
    ctx.drawImage(image, -w / 2, halfHeight - h, w, h);
    ctx.restore();
    lastDraw = drawKey;
  }
  if (s.pose !== oldPose) { pose.value = labels[s.pose]; oldPose = s.pose; }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

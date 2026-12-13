import { mountDesktopUpdater } from "./updater.ts";
import "./ui/components.ts";
import type { UiButton, UiCheck, UiInput, UiSelect } from "./ui/components.ts";
import { CatalogRequest, modelGroups } from "./model-catalog-ui.ts";
import type { CatalogProfile, ImageModel } from "./model-catalog-ui.ts";
import { showStatus } from "./ui/status.ts";
import { invoke } from "@tauri-apps/api/core";
import { mountManagement } from "./management.ts";
import { Runtime } from "./runtime.ts";
import type { ActionAssets, Point, Pose } from "./runtime.ts";
import { createDemoBridge } from "./wizard-demo.ts";
import { mountWizard } from "./wizard-ui.ts";
import { applyNativeProfile, clearNativeProfile, nativeImageBridge, readNativePackage } from "./native-bridge.ts";
import type { ActionId } from "./wizard.ts";
import type { SessionProfile } from "./native-bridge.ts";

import { demoAssets as assets } from "./demo-assets.ts";

const labels: Record<Pose, string> = { idle: "待机", walk: "跟随", petted: "摸头", lifted: "拎起", landed: "落地" };
const stage = document.querySelector<HTMLCanvasElement>("#stage")!;
const ctx = stage.getContext("2d")!;
const pose = document.querySelector<HTMLOutputElement>("#pose")!;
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
let renderedAssets: ActionAssets = assets;
let initializedPreview = false;
let lastDraw = "";
function resize() {
  const area = bounds();
  if (!area.width || !area.height) return;
  dpr = Math.min(3, window.devicePixelRatio || 1);
  stage.width = Math.round(stage.clientWidth * dpr);
  stage.height = Math.round(stage.clientHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (initializedPreview) runtime.resize(area);
  else {
    initializedPreview = true;
    runtime = new Runtime(renderedAssets, area, {x:area.width / 2,y:area.height - halfHeight});
  }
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
const inTauri = "__TAURI_INTERNALS__" in window;
const management = mountManagement(on => runtime.setFollowing(on));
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
  renderedAssets = next;
  runtime = new Runtime(next, bounds(), snapshot);
  runtime.setFollowing(management.previewFollowing());
  const sceneLabel = document.getElementById("scene-label");
  if (sceneLabel) sceneLabel.textContent = label;
  lastDraw = "";
}
const authoring = mountWizard(demo, (clips, kind, version) => {
  const old = releaseSaved;
  releaseSaved = undefined;
  activateScene(clips, kind === "gateway" && version ? "AI 桌宠 · 已保存宠物" : "AI 桌宠 · 合成演示素材");
  old?.();
  // Only Save and load in the native gateway flow opts into showing the
  // independently click-through pet. A local demo trial remains in the panel.
  if (inTauri && kind === "gateway" && version) {
    void invoke("set_desktop_pet_visible", { visible: true }).catch(() =>
      showStatus(profileField("pet-visibility-status"), "已保存；暂无法在桌面显示，可从托盘重试。", "warning")
    );
  }
}, inTauri);
function profileField<T extends HTMLElement>(id: string) { return document.getElementById(id) as T; }
const mode = profileField("wizard-mode");
const form = profileField<HTMLFormElement>("image-profile");
const setProfile = profileField<HTMLButtonElement>("profile-apply");
const enableDemo = profileField<UiButton>("profile-demo");
const profileStatus = profileField("profile-status");
const credential = profileField<UiInput>("profile-key");
const protocolControl = profileField<UiSelect>("profile-protocol");
const modelChoice = profileField<HTMLSelectElement>("profile-model-choice");
const customModel = profileField<UiInput>("profile-model");
const refreshModels = profileField<UiButton>("profile-model-refresh");
const modelManual = profileField<UiCheck>("profile-model-manual");
const modelStatus = profileField("profile-model-status");
const rootControl = profileField<UiInput>("profile-root");
const httpControl = profileField<UiCheck>("profile-http");
const consent = profileField<HTMLInputElement>("profile-consent");
const catalog = new CatalogRequest();
let listedModels: ImageModel[] = [];
let catalogLoading = false;
let changingProfile = false;

function modelId() {
  if (modelManual.checked) return (customModel.value ?? "").trim();
  return listedModels.some(x => x.id === modelChoice.value) ? modelChoice.value : "";
}
function updateModelControls() {
  const manual = modelManual.checked;
  modelChoice.disabled = !inTauri || catalogLoading || manual || !listedModels.length;
  customModel.hidden = !manual;
  customModel.disabled = !inTauri || !manual;
  customModel.required = manual;
  refreshModels.disabled = !inTauri || catalogLoading || !(rootControl.value ?? "").trim();
  setProfile.disabled = !inTauri || changingProfile || !modelId() || !consent.checked || !(rootControl.value ?? "").trim();
}
function renderModels(rows: ImageModel[], current = "") {
  const { groups, plain } = modelGroups(rows);
  const placeholder = new Option(rows.length ? "从列表选择模型" : "请先获取模型", "", true, true);
  placeholder.disabled = true;
  const make = ({id,label,verified}: ImageModel) => new Option(label + (verified ? "" : "（能力待确认）"), id);
  modelChoice.replaceChildren(placeholder, ...plain.map(make));
  for (const [label, entries] of groups) {
    const group = document.createElement("optgroup");
    group.label = label;
    group.append(...entries.map(make));
    modelChoice.append(group);
  }
  if (rows.some(x => x.id === current)) modelChoice.value = current;
  updateModelControls();
}
function profileDraft(): CatalogProfile | undefined {
  const protocol = protocolControl.value;
  if (protocol !== "magpie" && protocol !== "openai" && protocol !== "gemini") return;
  return {protocol, apiRoot: (rootControl.value ?? "").trim(), credential: credential.value || null, allowPrivateHttp: httpControl.checked};
}
function fingerprint(): readonly [unknown, string, string, boolean] {
  return [protocolControl.value, (rootControl.value ?? "").trim(), credential.value ?? "", Boolean(httpControl.checked)];
}
let lastDraft = fingerprint();
function invalidateModels() {
  const values = fingerprint();
  if (values.every((value, i) => value === lastDraft[i])) return;
  lastDraft = values;
  catalog.invalidate();
  listedModels = [];
  catalogLoading = false;
  refreshModels.textContent = "获取模型";
  modelStatus.textContent = "网关配置已更改，请重新获取模型。";
  renderModels(listedModels);
}
for (const field of [protocolControl, rootControl, credential, httpControl]) {
  for (const event of ["input", "change", "wa-input", "wa-change"]) field.addEventListener(event, invalidateModels);
}
for (const field of [modelChoice, modelManual, customModel, consent]) {
  for (const event of ["input", "change", "wa-input", "wa-change"]) field.addEventListener(event, updateModelControls);
}
refreshModels.addEventListener("click", async () => {
  if (!inTauri || catalogLoading) return;
  const draft = profileDraft();
  if (!draft?.apiRoot) return;
  lastDraft = fingerprint();
  const selected = modelChoice.value;
  catalogLoading = true;
  listedModels = [];
  updateModelControls();
  refreshModels.textContent = "读取中…";
  modelStatus.textContent = "正在读取网关模型，不会生成图片。";
  const loaded = await catalog.load(invoke, draft);
  if (!loaded) return; // A field changed while the old request was in flight.
  catalogLoading = false;
  refreshModels.textContent = "刷新模型";
  if ("error" in loaded) {
    modelStatus.textContent = loaded.error ?? "无法读取模型列表";
    renderModels([]);
    return;
  }
  listedModels = loaded.result?.models ?? [];
  modelStatus.textContent = listedModels.length === 0
    ? "未发现图像编辑模型，可在高级选项中手动指定。"
    : "找到 " + listedModels.length + " 项。" + (loaded.result?.incomplete ? "部分模型能力未能确认。" : "选择要用于此会话的模型。");
  renderModels(listedModels, selected);
});
updateModelControls();
const loadButton = profileField<UiButton>("wizard-load-package");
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
      if (explicit) showStatus(saveStatus, "还没有本地保存的宠物");
      return;
    }
    const previous = releaseSaved;
    activateScene(saved.clips, saved.restoredPrevious ? "AI 桌宠 · 已恢复上一版" : "AI 桌宠 · 已保存宠物");
    releaseSaved = saved.release;
    previous?.();
    authoring.releaseTrial();
    showStatus(saveStatus, saved.restoredPrevious ? "最新包未通过校验，已装载上一版" : "已从本地装载", saved.restoredPrevious ? "warning" : "success");
  } catch (error) {
    showStatus(saveStatus, error instanceof Error ? error.message : "读取失败，未替换当前宠物", "warning");
  } finally { loadingPackage = false; loadButton.disabled = false; }
}
loadButton.addEventListener("click", () => void loadPackage(true));
if (inTauri) void loadPackage(false);
if (!inTauri) {
  setProfile.disabled = true;
  enableDemo.disabled = true;
  showStatus(profileStatus, "浏览器预览仅支持演示；使用原生应用连接网关");
}
async function applyProfile(event: Event) {
  event.preventDefault();
  if (!inTauri || changingProfile || authoring.busy()) return;
  if (!consent.checked) return;
  const draft = profileDraft();
  const model = modelId();
  if (!draft || !model) return;
  const profile: SessionProfile = {...draft, model};
  credential.value = "";
  lastDraft = fingerprint();
  changingProfile = true;
  updateModelControls();
  try {
    await applyNativeProfile(invoke, profile);
    authoring.switchBridge(nativeImageBridge(invoke));
    showStatus(profileStatus, "已应用；还没测试连接或生成", "success");
    showStatus(mode, "网关模式：点生成时才发送所选图片或已确认母版。取消只停止采用结果，上游仍可能执行或扣费。确认全部动作后，可保存到本机并在离线时重开。");
  } catch (error) {
    showStatus(profileStatus, error instanceof Error ? error.message : "无法应用设置", "danger");
  } finally { profile.credential = null; changingProfile = false; updateModelControls(); }
}
form.addEventListener("submit", applyProfile);

enableDemo.addEventListener("click", async () => {
  if (!inTauri || changingProfile || authoring.busy()) return;
  credential.value = "";
  lastDraft = fingerprint();
  changingProfile = true;
  updateModelControls();
  try {
    await clearNativeProfile(invoke);
    authoring.switchBridge(demo);
    showStatus(profileStatus, "已清除会话网关");
    showStatus(mode, "演示模式：候选和动作是内置素材，不调用网关；试播不保存到磁盘。");
  } catch (error) {
    showStatus(profileStatus, error instanceof Error ? error.message : "无法清除设置", "danger");
  } finally { changingProfile = false; updateModelControls(); }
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

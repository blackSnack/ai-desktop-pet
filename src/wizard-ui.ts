import type { UiButton, UiDialog } from "./ui/components.ts";
import { connectDialogFocus } from "./ui/focus.ts";
import { promptPreview } from "./ui/prompt-preview.ts";
import { showStatus } from "./ui/status.ts";
import type { ActionAssets, ActionClip } from "./runtime.ts";
import { Wizard, requiredActions, referenceSlots } from "./wizard.ts";
import type { ActionId, JobStatus, ReferenceImage, ReferenceSlot, WizardBridge } from "./wizard.ts";

const states: Record<JobStatus, string> = {
  empty: "待处理", running: "正在处理", review: "待确认", accepted: "已确认",
  quality: "候选不可装载", failed: "未能读取候选，请重试", cancelled: "已取消"
};
const actionTitles: Record<ActionId, string> = { idle: "待机", walk: "走路", petted: "摸头", lifted: "拖起" };
const inputTypes = ["image/png", "image/jpeg", "image/webp"];
const maxBytes = 8 * 1024 * 1024;
const maxPixels = 16_000_000;

function byId<T extends HTMLElement>(id: string) { return document.getElementById(id) as T; }
function make<K extends keyof HTMLElementTagNameMap>(tag: K, value?: string) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  return node;
}
function button(label: string, handler: () => void) {
  const node = document.createElement("wa-button") as UiButton;
  node.textContent = label;
  node.setAttribute("size", "small");
  node.type = "button";
  node.addEventListener("click", handler);
  return node;
}
function imageState(img: HTMLImageElement, src?: string) {
  img.hidden = !src;
  if (src) {
    if (img.getAttribute("src") !== src) img.src = src;
  } else img.removeAttribute("src");
}

export function mountWizard(bridge: WizardBridge, apply: (clips: Pick<ActionAssets, ActionId>, kind: WizardBridge["kind"], version?: string) => void, nativeWindow: boolean) {
  const dialog = byId<UiDialog>("wizard");
  const wizard = new Wizard(bridge);
  const disposers = new Set<WizardBridge>([bridge]);
  let trialUrls = new Set<string>();
  const generate = byId<UiButton>("master-generate");
  const accept = byId<UiButton>("master-accept");
  const discard = byId<UiButton>("master-discard");
  const masterStatus = byId("master-status");
  const masterPreview = byId<HTMLImageElement>("master-preview");
  const actionList = byId("action-list");
  byId("master-prompt").textContent = promptPreview.master;
  const publish = byId<UiButton>("wizard-publish");
  const saveStatus = byId("wizard-save-status");
  const cancel = byId<UiButton>("wizard-cancel-job");
  const refs = {
    threeView: {
      input: byId<HTMLInputElement>("ref-threeView"), image: byId<HTMLImageElement>("preview-threeView"),
      status: byId("detail-threeView"), change: 0, pending: false
    },
    front: {
      input: byId<HTMLInputElement>("ref-front"), image: byId<HTMLImageElement>("preview-front"),
      status: byId("detail-front"), change: 0, pending: false
    }
  };
  let revoke = new Map<ReferenceSlot, string>();
  let playing: { id: ActionId; timer: ReturnType<typeof setInterval> } | undefined;

  function createActionCard(id: ActionId) {
    const row = make("section");
    const title = make("h3", actionTitles[id]);
    const status = document.createElement("wa-callout");
    const description = make("details");
    const prompt = make("pre", promptPreview[id]);
    prompt.className = "wizard-prompt"; prompt.lang = "en";
    description.append(make("summary", "查看系统提示词（可选）"), prompt);
    status.setAttribute("aria-live", "polite");
    const img = make("img"); img.alt = actionTitles[id] + "候选";
    const g = button("加载演示", () => void wizard.generateAction(id));
    const a = button("确认", () => wizard.acceptAction(id));
    const play = button("播放", () => playAction(id));
    g.setAttribute("variant", "brand");
    for (const b of [g, a, play]) b.textContent = actionTitles[id] + "：" + b.textContent;
    const controls = make("div"); controls.className = "wizard-controls";
    controls.append(g,a,play);
    row.append(title, description, img, status, controls);
    actionList.append(row);
    return { img, g, a, status, play };
  }
  const cards = {
    idle: createActionCard("idle"), walk: createActionCard("walk"),
    petted: createActionCard("petted"), lifted: createActionCard("lifted")
  } satisfies Record<ActionId, ReturnType<typeof createActionCard>>;

  function stopPlayback() {
    if (!playing) return;
    clearInterval(playing.timer);
    playing = undefined;
  }
  function playAction(id: ActionId) {
    const action = wizard.snapshot().actions[id];
    const clip: ActionClip | undefined = (action.candidate ?? action.accepted)?.clip;
    if (!clip || clip.frames.length < 2) return;
    stopPlayback();
    let i = 0, shown = 0;
    const show = () => {
      imageState(cards[id].img, clip.frames[i]);
      shown += 1;
      if (shown >= clip.frames.length * (clip.loop ? 3 : 1)) { stopPlayback(); return; }
      i = (i + 1) % clip.frames.length;
    };
    playing = { id, timer: setInterval(show, 1000 / clip.fps) };
    show();
  }

  async function pick(slot: ReferenceSlot) {
    const row = refs[slot];
    const file = row.input.files?.[0];
    const ownChange = ++row.change;
    row.input.value = "";
    if (!file) return;
    row.pending = true;
    showStatus(row.status, "正在本地检查图片");
    update();
    try {
      if (!inputTypes.includes(file.type) || file.size === 0 || file.size > maxBytes) {
        throw new Error("请选择 8 MiB 以内的 PNG、JPEG 或 WebP");
      }
      const bitmap = await createImageBitmap(file);
      const n = bitmap.width * bitmap.height;
      bitmap.close();
      if (n <= 0 || n > maxPixels) throw new Error("图像解码尺寸超出 1600 万像素");
      if (row.change !== ownChange) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (row.change !== ownChange) return;
      const previewSrc = URL.createObjectURL(file);
      const ref: ReferenceImage = { name: file.name, mimeType: file.type, bytes, previewSrc };
      const previous = revoke.get(slot);
      revoke.set(slot, previewSrc);
      wizard.setReference(slot, ref);
      if (previous) URL.revokeObjectURL(previous);
      showStatus(row.status, file.name, "success");
    } catch (error) {
      if (row.change === ownChange) {
        const message = error instanceof Error && (error.message.startsWith("请选择") || error.message.startsWith("图像解码"))
          ? error.message : "图片无法解码";
        showStatus(row.status, message + "；已有素材未更改", "warning");
      }
    } finally {
      if (row.change === ownChange) { row.pending = false; update(); }
    }
  }
  for (const slot of referenceSlots) refs[slot].input.addEventListener("change", () => void pick(slot));
  generate.addEventListener("click", () => void wizard.generateMaster());
  accept.addEventListener("click", () => wizard.acceptMaster());
  discard.addEventListener("click", () => wizard.discardMasterPreview());
  cancel.addEventListener("click", () => wizard.cancel());
  const focus = connectDialogFocus({ dialog, trigger: byId<UiButton>("open-wizard"),
    initialTarget: () => nativeWindow ? byId("profile-root") : refs.threeView.input, onClose: stopPlayback });
  publish.addEventListener("click", async () => {
    if (!wizard.snapshot().canPublish) return;
    showStatus(saveStatus, "");
    try {
      const result = await wizard.publishCurrent();
      if (!result) return;
      trialUrls = new Set(Object.values(result.clips).flatMap(clip => [...clip.frames]));
      apply(result.clips, result.kind, result.version);
      update();
      focus.close();
    } catch (error) {
      showStatus(saveStatus, error instanceof Error ? error.message : "未保存，保留原素材", "danger");
    }
  });
  byId("wizard-close").addEventListener("click", focus.close);
  function reset(next?: WizardBridge) {
    for (const slot of referenceSlots) {
      refs[slot].change += 1;
      refs[slot].pending = false;
      showStatus(refs[slot].status, "未选择");
      refs[slot].input.value = "";
    }
    showStatus(saveStatus, "");
    if (next) { disposers.add(next); wizard.use(next); }
    else wizard.clear();
    for (const url of revoke.values()) URL.revokeObjectURL(url);
    revoke = new Map();
  }
  byId("wizard-reset").addEventListener("click", () => { if (!wizard.snapshot().busy) reset(); });
  wizard.onChange(() => { stopPlayback(); update(); });
  function update() {
    const { refs: selected, master, actions, busy, canCancel, canPublish, identityVersion, kind } = wizard.snapshot();
    const demo = kind === "synthetic";
    const picking = referenceSlots.some(slot => refs[slot].pending);
    for (const slot of referenceSlots) imageState(refs[slot].image, selected[slot]?.previewSrc);
    const ready = !!selected.threeView && !!selected.front;
    generate.disabled = !!busy || picking || !ready;
    generate.textContent = demo ? "加载母版演示" : "发送两张参考图并生成母版";
    accept.disabled = !!busy || picking || master.status !== "review";
    discard.hidden = !master.candidate;
    discard.disabled = !!busy || picking;
    showStatus(masterStatus, (master.error ?? states[master.status]) + (master.accepted ? " · 已锁定母版 #" + identityVersion : ""),
      master.error || master.status === "quality" ? "warning" : master.status === "accepted" ? "success" : "neutral");
    imageState(masterPreview, (master.candidate ?? master.accepted)?.previewSrc);
    const allowed = !!master.accepted && !master.candidate && !picking;
    cancel.hidden = !canCancel;
    publish.disabled = !canPublish || !allowed;
    publish.textContent = busy === "publish" ? "正在保存" : demo ? "装到窗口试播" : "保存并装载";
    byId<UiButton>("wizard-reset").disabled = !!busy;
    for (const slot of referenceSlots) refs[slot].input.disabled = busy === "publish";
    for (const id of requiredActions) {
      const row = actions[id], card = cards[id];
      const clip = (row.candidate ?? row.accepted)?.clip;
      showStatus(card.status, (row.error ?? states[row.status]) + (row.accepted && row.status !== "accepted" ? " · 保留上次确认" : "")
        + (clip ? " · 母版 #" + identityVersion : ""),
        row.error || row.status === "quality" ? "warning" : row.status === "accepted" ? "success" : "neutral");
      card.g.disabled = !allowed || !!busy;
      const again = row.status !== "empty" && row.status !== "running";
      card.g.textContent = actionTitles[id] + "：" + (demo ? (again ? "重试演示" : "加载演示") : (again ? "重试生成" : "生成动作"));
      card.a.disabled = !allowed || !!busy || row.status !== "review";
      card.play.disabled = !clip || clip.frames.length < 2;
      if (playing?.id !== id) imageState(card.img, clip?.frames[0]);
    }
    const retain = new Set(trialUrls);
    for (const candidate of [master.candidate, master.accepted]) if (candidate) retain.add(candidate.previewSrc);
    for (const row of Object.values(actions)) for (const candidate of [row.candidate,row.accepted])
      for (const url of candidate?.clip.frames ?? []) retain.add(url);
    for (const adapter of disposers) adapter.prune?.(retain);
  }
  update();
  return { switchBridge: reset, busy: () => !!wizard.snapshot().busy,
    releaseTrial: () => { trialUrls.clear(); update(); } };
}

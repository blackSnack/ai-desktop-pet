import { WizardFailure } from "./wizard.ts";
import { requiredActions } from "./wizard.ts";
import type { ActionId, ReferenceImage, WizardBridge } from "./wizard.ts";

export interface SessionProfile {
  protocol: "magpie" | "openai" | "gemini";
  apiRoot: string;
  model: string;
  credential: string | null;
  allowPrivateHttp: boolean;
}
interface Candidate { id: string; frames: string[]; qualityIssue?: string | null }
export interface NativeInvoke { <T>(command: string, args: Record<string, unknown>): Promise<T> }

const codes: Record<string, string> = {
  "profile-missing": "请先应用本次会话的网关设置",
  "profile-invalid": "网关地址、模型或凭据格式无效",
  "transport-insecure": "当前地址的 HTTP 策略不允许发送图片或凭据",
  "authentication": "网关拒绝了凭据",
  "rate-limit": "网关限流；请先检查服务状态",
  "network": "无法连接已配置的网关",
  "timeout-unknown": "请求超时；先到网关核对是否已执行或扣费",
  "image-input-invalid": "参考图或请求超限，请检查输入",
  "input-too-large": "图片尺寸或文件体积超限",
  "decode-error": "图片无法解码或格式与声明不符",
  "image-endpoint-unsupported": "此协议与模型没有返回可用的内联图片",
  "invalid-output": "网关返回的图片无效或超限",
  "transparent-padding-required": "网关返回的图像没有透明留边，不能装载；可换图或重试，已有素材不变",
  "walk-panels-invalid": "走路图未得到两张可分别裁切的姿态；未替换已有素材",
  "walk-panels-identical": "两张走路姿态相同；未替换已有素材",
  "subject-empty": "图片没有可用主体；未替换已有素材",
  "master-pending": "请先确认或丢弃母版候选",
  "master-not-confirmed": "本次会话没有这张已确认的母版",
  "candidate-stale": "候选已经失效，旧素材未更改",
  "storage-unavailable": "本地存储不可用，保留上次有效素材",
  "invalid-package": "素材包校验失败，保留上次有效素材",
  "no-valid-package": "未找到完整可用的历史素材包",
  "busy": "上次请求仍在结束；请先核对网关状态",
  "session-limit": "本次应用会话的请求次数达到上限",
  "redirect-refused": "拒绝转发到未指定的目的地"
};
const qualityCodes = new Set(["transparent-padding-required","walk-panels-invalid","walk-panels-identical","subject-empty"]);
function fail(error: unknown): never {
  const code = typeof error === "string" ? error : "";
  throw new WizardFailure(Object.hasOwn(codes, code) ? codes[code]! : "未完成，未替换现有素材");
}

function wireImage(ref: ReferenceImage) {
  let binary = "";
  for (let i = 0; i < ref.bytes.length; i += 8192) binary += String.fromCharCode(...ref.bytes.subarray(i, i + 8192));
  return { mimeType: ref.mimeType, data: btoa(binary) };
}

export async function applyNativeProfile(invoke: NativeInvoke, profile: SessionProfile) {
  try { await invoke("set_image_profile", { profile }); } catch (error) { fail(error); }
}

export async function clearNativeProfile(invoke: NativeInvoke) {
  try { await invoke("clear_image_profile", {}); } catch (error) { fail(error); }
}

function urls(contents: string[], own: Set<string>) {
  return contents.map(value => {
    const binary = atob(value);
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    own.add(url);
    return url;
  });
}
function clip(id: ActionId, frames: string[]) {
  return { frames, fps: id === "walk" ? 8 : id === "petted" ? 2 : 1, loop: id !== "petted" };
}
function isVersion(value: unknown): value is string {
  return typeof value === "string" && value.length >= 16 && value.length <= 64 && /^[a-zA-Z0-9-]+$/.test(value);
}
function images(value: unknown, count: number): value is string[] {
  return Array.isArray(value) && value.length === count
    && value.every(x => typeof x === "string" && x.length > 0 && x.length <= 2_800_000);
}
export async function readNativePackage(invoke: NativeInvoke) {
  interface Stored {version: string; restoredPrevious: boolean; actions: Record<ActionId, unknown>}
  let result: Stored | null;
  try { result = await invoke<Stored | null>("load_native_package", {}); }
  catch (error) { fail(error); }
  if (result === null) return undefined;
  if (!isVersion(result?.version) || typeof result.restoredPrevious !== "boolean" || !result.actions) fail("invalid-package");
  const own = new Set<string>();
  const release = () => { for (const url of own) URL.revokeObjectURL(url); own.clear(); };
  const decodeAction = (id: ActionId) => {
    const encoded = result.actions[id];
    if (!images(encoded, id === "walk" ? 2 : 1)) fail("invalid-package");
    return clip(id, urls(encoded, own));
  };
  try {
    const clips = {
      idle: decodeAction("idle"), walk: decodeAction("walk"),
      petted: decodeAction("petted"), lifted: decodeAction("lifted")
    } satisfies Record<ActionId, ReturnType<typeof clip>>;
    return { clips, version: result.version, restoredPrevious: result.restoredPrevious, release };
  } catch { release(); fail("invalid-package"); }
}

export function nativeImageBridge(invoke: NativeInvoke): WizardBridge {
  const assets = new Set<string>();
  function parsed(candidate: Candidate, ticket: string, count: number) {
    if (candidate?.id !== ticket || !images(candidate.frames, count)) fail("");
    const own = new Set<string>();
    try {
      const decoded = urls(candidate.frames, own);
      for (const url of own) assets.add(url);
      return decoded;
    } catch { for (const url of own) URL.revokeObjectURL(url); fail("invalid-output"); }
  }
  async function job(command: string, request: Record<string, unknown>, signal: AbortSignal, count: number) {
    if (signal.aborted) throw new WizardFailure("已取消");
    const ticket = crypto.randomUUID();
    let result: Candidate;
    const abort = () => { void invoke("abort_image_job", { ticket }).catch(() => undefined); };
    signal.addEventListener("abort", abort, { once: true });
    try { result = await invoke<Candidate>(command, { ticket, ...request }); }
    catch (error) { fail(error); }
    finally { signal.removeEventListener("abort", abort); }
    if (signal.aborted) { abort(); throw new WizardFailure("已取消"); }
    const issue = result?.qualityIssue;
    if (issue != null && !qualityCodes.has(issue)) fail("");
    const frames = parsed(result, ticket, issue ? 1 : count);
    return { id: result.id, frames, qualityIssue: issue ? codes[issue]! : undefined };
  }
  return {
    kind: "gateway",
    async createMaster({ references, signal }) {
      const result = await job("request_native_master", {
        refs: { threeView: wireImage(references.threeView), front: wireImage(references.front) }
      }, signal, 1);
      return { candidateId: result.id, previewSrc: result.frames[0]!, qualityIssue: result.qualityIssue, provenance: "gateway" };
    },
    async confirmMaster(candidate) {
      try { await invoke("confirm_native_master", { candidateId: candidate.candidateId }); }
      catch (error) { fail(error); }
    },
    async discardMaster(candidate) {
      try { await invoke("discard_native_master", { candidateId: candidate.candidateId }); }
      catch (error) { fail(error); }
    },
    async confirmAction(candidate) {
      try { await invoke("confirm_native_action", { candidateId: candidate.candidateId, action: candidate.actionId }); }
      catch (error) { fail(error); }
    },
    async publish(master, candidates) {
      const clipIds = Object.fromEntries(requiredActions.map(id => [id, candidates[id].candidateId]));
      let version: string;
      try { version = await invoke<string>("publish_native_package", { masterId: master.candidateId, clipIds }); }
      catch (error) { fail(error); }
      if (!isVersion(version)) fail("invalid-package");
      return version;
    },
    async createAction({ master, identityVersion, actionId, signal }) {
      const walk = actionId === "walk";
      const result = await job("request_native_action", { masterId: master.candidateId, action: actionId }, signal, walk ? 2 : 1);
      return { candidateId: result.id, actionId, identityVersion, qualityIssue: result.qualityIssue, provenance: "gateway",
        clip: clip(actionId, result.frames) };
    },
    prune(retain) {
      for (const url of assets) if (!retain.has(url)) { URL.revokeObjectURL(url); assets.delete(url); }
    }
  };
}

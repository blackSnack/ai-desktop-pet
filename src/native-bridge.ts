import { WizardFailure } from "./wizard.ts";
import type { ReferenceImage, WizardBridge } from "./wizard.ts";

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
  "candidate-stale": "这个母版候选已失效",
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

export function nativeImageBridge(invoke: NativeInvoke): WizardBridge {
  const assets = new Set<string>();
  function parsed(candidate: Candidate, ticket: string, count: number) {
    if (candidate?.id !== ticket || !Array.isArray(candidate.frames) || candidate.frames.length !== count ||
      candidate.frames.some(x => typeof x !== "string" || x.length === 0 || x.length > 2_500_000)) fail("");
    return candidate.frames.map(contents => {
      const binary = atob(contents);
      const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      assets.add(url);
      return url;
    });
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
    async createAction({ master, identityVersion, actionId, signal }) {
      const walk = actionId === "walk";
      const result = await job("request_native_action", { masterId: master.candidateId, action: actionId }, signal, walk ? 2 : 1);
      return { candidateId: result.id, actionId, identityVersion, qualityIssue: result.qualityIssue, provenance: "gateway",
        clip: { frames: result.frames, fps: walk ? 7 : actionId === "petted" ? 2 : 1, loop: walk || actionId === "idle" || actionId === "lifted" } };
    },
    prune(retain) {
      for (const url of assets) if (!retain.has(url)) { URL.revokeObjectURL(url); assets.delete(url); }
    }
  };
}

import type { NativeInvoke, SessionProfile } from "./native-bridge.ts";

export type CatalogProfile = Omit<SessionProfile, "model">;
export interface ImageModel { id: string; label: string; provider: string | null; isGroup: boolean; verified: boolean }
export interface ModelCatalog { models: ImageModel[]; incomplete: boolean }

export function catalogError(error: unknown): string {
  switch (error) {
    case "authentication": return "网关拒绝访问。请检查凭据。";
    case "rate-limit": return "网关请求频率受限，请稍后刷新。";
    case "transport-insecure": return "此地址的 HTTP 未经允许。";
    case "profile-invalid": return "请检查网关地址和凭据。";
    case "catalog-unsupported": return "此网关未提供图像编辑模型列表。可在高级选项中手动指定。";
    case "catalog-invalid": return "网关的模型列表格式不受支持。可在高级选项中手动指定。";
    case "redirect-refused": return "网关返回了重定向。请直接输入实际网关地址。";
    case "network": return "无法连接网关。确认应用已运行、地址无误后刷新。";
    default: return "暂时无法读取模型，请检查网关后刷新。";
  }
}

/** Per-request revision, never persisted. A previous gateway response cannot
 * repopulate the picker once any part of the current draft has changed. */
export class CatalogRequest {
  #revision = 0;
  invalidate(): void { ++this.#revision; }
  async load(invoke: NativeInvoke, profile: CatalogProfile) {
    const revision = ++this.#revision;
    try {
      const result = await invoke<ModelCatalog>("list_image_models", {profile});
      return revision === this.#revision ? { result } : undefined;
    } catch (error) {
      return revision === this.#revision ? { error: catalogError(error) } : undefined;
    } finally { profile.credential = null; }
  }
}

export function modelGroups(models: ImageModel[]) {
  const groups = new Map<string, ImageModel[]>();
  const plain: ImageModel[] = [];
  for (const model of models) {
    const group = model.isGroup ? "路由组" : model.provider;
    if (!group) { plain.push(model); continue; }
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(model);
  }
  return {groups, plain};
}
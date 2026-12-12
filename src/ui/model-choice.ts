export const MAGPIE_MODEL = "gflow/nano3";
export function chosenImageModel(protocol: string, modelChoice: string, customModel: string) {
  return protocol === "magpie" && modelChoice === "suggested" ? MAGPIE_MODEL : customModel.trim();
}
export function usesCustomModel(protocol: string, modelChoice: string) {
  return protocol !== "magpie" || modelChoice !== "suggested";
}

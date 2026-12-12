export type Tone = "neutral" | "success" | "warning" | "danger";
export function showStatus(node: HTMLElement, message: string, tone: Tone = "neutral") {
  node.setAttribute("variant", tone);
  node.hidden = !message;
  if (node.textContent !== message) node.textContent = message;
}

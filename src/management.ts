import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

type DesktopState = { visible: boolean; following: boolean; tray: boolean };
const native = "__TAURI_INTERNALS__" in window;
const windows = native && /Windows/i.test(navigator.userAgent);
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function mountManagement(setPreviewFollowing: (on: boolean) => void) {
  const follow = byId<HTMLButtonElement>("follow");
  const visible = byId<HTMLButtonElement>("desktop-visible");
  const close = byId<HTMLButtonElement>("close");
  const hint = byId("stage-hint");
  const status = byId("desktop-status");
  let state: DesktopState = { visible: false, following: false, tray: false };
  let busy = false;
  let received = 0;
  let disposed = false;

  function message(text: string) {
    status.textContent = text;
    status.hidden = !text;
  }

  function render() {
    follow.disabled = busy || (windows && !state.visible);
    visible.disabled = busy || !windows;
    close.disabled = !state.tray;
    follow.setAttribute("aria-pressed", String(state.following));
    follow.textContent = state.following ? "关闭" : "开启";
    visible.setAttribute("aria-pressed", String(state.visible));
    visible.textContent = state.visible ? "隐藏" : "显示";
    hint.textContent = windows ? "点击会交给下方应用。" : "预览模式仅在管理面板中跟随。";
    setPreviewFollowing(!windows && state.following);
  }
  render();

  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-panel]"));
  const sections = Array.from(document.querySelectorAll<HTMLElement>(".page-section"));
  for (const tab of tabs) tab.addEventListener("click", () => {
    for (const item of tabs) {
      if (item === tab) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
    for (const section of sections) section.hidden = section.id !== tab.dataset.panel;
    sections.find(x => x.id === tab.dataset.panel)?.querySelector("h1")?.focus({preventScroll: true});
  });
  const stepButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-workflow-step]"));
  const blocks = Array.from(document.querySelectorAll<HTMLElement>("[data-workflow-block]"));
  const prev = byId<HTMLButtonElement>("workflow-prev");
  const next = byId<HTMLButtonElement>("workflow-next");
  let step = 0;
  function showStep(index: number) {
    step = Math.max(0, Math.min(stepButtons.length - 1, index));
    for (const [i, button] of stepButtons.entries()) {
      if (i === step) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    }
    for (const block of blocks) block.hidden = block.dataset.workflowBlock !== stepButtons[step]?.dataset.workflowStep;
    prev.hidden = step === 0;
    next.hidden = step === stepButtons.length - 1;
    blocks.find(block => !block.hidden)?.querySelector("h2")?.focus({preventScroll: true});
  }
  for (const [index, button] of stepButtons.entries()) button.addEventListener("click", () => showStep(index));
  prev.addEventListener("click", () => showStep(step - 1));
  next.addEventListener("click", () => showStep(step + 1));
  async function change(action: () => Promise<DesktopState>, explanation: string) {
    if (busy) return;
    busy = true;
    message("");
    render();
    const before = received;
    try {
      const current = await action();
      if (received === before) state = current;
    } catch { message(explanation); }
    finally { busy = false; render(); }
  }

  follow.addEventListener("click", () => {
    if (!windows) { state.following = !state.following; render(); return; }
    void change(async () => {
      await invoke<boolean>("set_desktop_follow", {enabled: !state.following});
      return invoke<DesktopState>("desktop_management_state");
    }, "无法切换跟随。你仍可从托盘隐藏或退出桌宠。");
  });
  visible.addEventListener("click", () => void change(
    () => invoke<DesktopState>("set_desktop_pet_visible", {visible: !state.visible}),
    "无法切换显示。现有状态没有改变。"
  ));
  close.addEventListener("click", () => void invoke("hide_desktop_panel").catch(() => message("无法收起面板。")));
  if (windows) {
    void (async () => {
      const unlisten = await getCurrentWindow().listen<DesktopState>("desktop-management-state", event => {
        received += 1;
        state = event.payload;
        render();
      });
      if (disposed) { unlisten(); return; }
      window.addEventListener("pagehide", unlisten, {once: true});
      const before = received;
      const initial = await invoke<DesktopState>("desktop_management_state");
      if (received === before) { state = initial; render(); }
    })().catch(() => message("系统托盘不可用。"));
  }
  window.addEventListener("pagehide", () => { disposed = true; }, {once: true});
  return { previewFollowing: () => !windows && state.following };
}
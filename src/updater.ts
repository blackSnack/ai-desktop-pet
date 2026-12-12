type InstalledVersion = { version: string; updatesEnabled: boolean };
type Feedback =
  | { state: "disabled" | "ready" | "checking" | "current" | "installing" | "handoff" | "failed"; current?: string; message?: string }
  | { state: "available"; current: string; version: string; notes: string };
type UpdateReply = { state: "disabled" | "current" } | { state: "available"; version: string; notes: string };
type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const errors: Record<string, string> = {
  "update-channel-invalid": "发布来源不符合此版本的更新规则。未安装。",
  "update-check-required": "候选版本已失效，请重新检查。",
  "update-work-in-progress": "创角任务仍在处理，请稍后重新检查。",
  "update-install-failed": "下载、验证或启动安装失败。可以重新检查。",
  "update-check-failed": "无法获取发布信息。稍后可手动重试。",
  "update-unavailable": "此版本暂时无法检查更新。"
};
function errorMessage(error: unknown, fallback: string) {
  return typeof error === "string" && Object.hasOwn(errors, error) ? errors[error]! : fallback;
}

export function desktopUpdateController(invoke: Invoke | undefined, show: (feedback: Feedback) => void,
    canInstall: () => boolean) {
  let current = "", initialized = false, enabled = false, working = false, pending = "";
  const transition = (state: Exclude<Feedback["state"], "available">, message?: string) =>
    show({ state, current, message });

  async function check() {
    if (!invoke || !enabled || working) return;
    working = true;
    pending = "";
    transition("checking");
    try {
      const result = await invoke<UpdateReply>("check_desktop_update");
      if (result.state === "available") {
        pending = result.version;
        show({ state: "available", current, version: pending, notes: result.notes });
      } else {
        enabled = result.state !== "disabled";
        transition(result.state);
      }
    } catch (error) {
      transition("failed", errorMessage(error, "无法检查更新。"));
    } finally { working = false; }
  }

  return {
    async start() {
      if (initialized) return;
      initialized = true;
      if (!invoke) { transition("disabled"); return; }
      try {
        const response = await invoke<InstalledVersion>("installed_version");
        current = response.version;
        enabled = response.updatesEnabled;
        transition(enabled ? "ready" : "disabled");
      } catch {
        transition("disabled", "无法读取原生版本信息。");
      }
      if (enabled) await check();
    },
    check,
    async install() {
      if (!invoke || !enabled || working || !pending || !canInstall()) return;
      working = true;
      const version = pending;
      pending = "";
      transition("installing");
      try {
        await invoke<void>("install_desktop_update", { version });
        transition("handoff");
      } catch (error) {
        transition("failed", errorMessage(error, "未能启动安装。请重新检查。"));
      } finally { working = false; }
    }
  };
}

export function mountDesktopUpdater(invoke: Invoke | undefined, authoringBusy: () => boolean) {
  const panel = document.querySelector<HTMLDialogElement>("#updates-panel")!;
  const wizard = document.querySelector<HTMLDialogElement>("#wizard")!;
  const open = document.querySelector<HTMLButtonElement>("#open-updates")!;
  const close = document.querySelector<HTMLButtonElement>("#updates-close")!;
  const check = document.querySelector<HTMLButtonElement>("#updates-check")!;
  const install = document.querySelector<HTMLButtonElement>("#updates-install")!;
  const state = document.querySelector<HTMLOutputElement>("#updates-status")!;
  const version = document.querySelector<HTMLOutputElement>("#installed-app-version")!;
  const notes = document.querySelector<HTMLPreElement>("#updates-notes")!;
  let installing = false;
  const controller = desktopUpdateController(invoke, (feedback) => {
    installing = feedback.state === "installing";
    version.value = feedback.current || "未读取";
    close.disabled = installing;
    check.disabled = ["disabled", "checking", "installing", "handoff"].includes(feedback.state);
    install.hidden = feedback.state !== "available";
    notes.hidden = feedback.state !== "available";
    notes.textContent = feedback.state === "available" ? feedback.notes || "此版本未附说明。" : "";
    const statuses = {
      disabled: "此预览或非 Windows 构建未启用签名自动更新。",
      ready: "等待检查。",
      checking: "正在检查正式版本…",
      current: "当前已是最新版本。",
      available: feedback.state === "available" ? `发现 ${feedback.version}。安装后将重启桌宠。` : "",
      installing: "正在下载并验证签名；验证通过后启动安装器…",
      handoff: "已交给 Windows 安装程序。请在重启后核对当前版本。",
      failed: "更新未完成。"
    };
    state.value = (feedback.state !== "available" && feedback.message) || statuses[feedback.state];
    open.textContent = feedback.state === "available" ? "有更新" : "更新";
  }, () => panel.open && !wizard.open && !authoringBusy());
  open.addEventListener("click", () => { if (!panel.open && !wizard.open && !authoringBusy()) panel.showModal(); });
  close.addEventListener("click", () => { if (!installing) panel.close(); });
  panel.addEventListener("cancel", event => { if (installing) event.preventDefault(); });
  check.addEventListener("click", () => void controller.check());
  install.addEventListener("click", () => void controller.install());
  void controller.start();
}

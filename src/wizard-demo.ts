import type { ActionAssets } from "./runtime.ts";
import type { WizardBridge } from "./wizard.ts";

// Local SVG fixtures only. Does not read reference pixels, contact the
// network, call a model, publish/export a package or report generated art.
export function createDemoBridge(assets: ActionAssets): WizardBridge {
  let seq = 0;
  const wait = async (signal: AbortSignal) => {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) { reject(new Error("cancelled")); return; }
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        resolve();
      }, 120);
      function cancel() { clearTimeout(timer); reject(new Error("cancelled")); }
      signal.addEventListener("abort", cancel, { once: true });
    });
  };
  return {
    kind: "synthetic",
    async createMaster({ signal }) {
      await wait(signal);
      return { candidateId: "demo-master-" + ++seq, previewSrc: assets.idle.frames[0]!, provenance: "synthetic" };
    },
    async createAction({ identityVersion, actionId, signal }) {
      await wait(signal);
      return { candidateId: "demo-action-" + ++seq, actionId, identityVersion, clip: assets[actionId], provenance: "synthetic" };
    }
  };
}

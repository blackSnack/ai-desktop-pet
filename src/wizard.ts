import type { ActionAssets, ActionClip } from "./runtime.ts";

export const referenceSlots = ["threeView", "front"] as const;
export type ReferenceSlot = typeof referenceSlots[number];
export const requiredActions = ["idle", "walk", "petted", "lifted"] as const;
export type ActionId = typeof requiredActions[number];
export type JobStatus = "empty" | "running" | "review" | "accepted" | "failed" | "cancelled";

export interface ReferenceImage {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly previewSrc: string;
}
export interface MasterCandidate {
  readonly candidateId: string;
  readonly previewSrc: string;
  readonly provenance: "synthetic" | "gateway";
}
export interface ActionCandidate {
  readonly candidateId: string;
  readonly identityVersion: number;
  readonly actionId: ActionId;
  readonly clip: ActionClip;
  readonly provenance: "synthetic" | "gateway";
}
type MasterRequest = {
  readonly references: Readonly<Record<ReferenceSlot, ReferenceImage>>;
  readonly signal: AbortSignal;
};
type ActionRequest = {
  readonly master: MasterCandidate;
  readonly identityVersion: number;
  readonly actionId: ActionId;
  readonly signal: AbortSignal;
};

// Demo passes session input objects here; a production controller adapter first
// stages selected files natively, then starts jobs using asset IDs, an approved
// master revision and a configured profile ID. Credentials, base URLs, and
// arbitrary filesystem paths never belong in job commands or the canvas.
export interface WizardBridge {
  readonly kind: "synthetic" | "gateway";
  createMaster(request: MasterRequest): Promise<MasterCandidate>;
  createAction(request: ActionRequest): Promise<ActionCandidate>;
}

interface Job<T> { status: JobStatus; candidate?: T; accepted?: T; }
type ChangeHandler = () => void;

function validClip(c: ActionClip | undefined): c is ActionClip {
  return !!c && Array.isArray(c.frames) && c.frames.length > 0 && c.frames.length <= 120 &&
    c.frames.every(x => typeof x === "string" && x.length > 0) &&
    Number.isFinite(c.fps) && c.fps > 0 && c.fps <= 60 && typeof c.loop === "boolean";
}

export class Wizard {
  private readonly bridge: WizardBridge;
  private references: Partial<Record<ReferenceSlot, ReferenceImage>> = {};
  private master: Job<MasterCandidate> = { status: "empty" };
  private actions = this.emptyActions();
  private identityVersion = 0;
  private current?: { key: "master" | ActionId; controller: AbortController };
  private listener: ChangeHandler = () => {};

  constructor(bridge: WizardBridge) { this.bridge = bridge; }
  onChange(listener: ChangeHandler) { this.listener = listener; }

  snapshot() {
    const refs = Object.fromEntries(referenceSlots.flatMap(slot => {
      const r = this.references[slot];
      return r ? [[slot, { name: r.name, previewSrc: r.previewSrc }]] : [];
    })) as Partial<Record<ReferenceSlot, { name: string; previewSrc: string }>>;
    const actions = Object.fromEntries(requiredActions.map(id => [id, { ...this.actions[id] }])) as Record<ActionId, Job<ActionCandidate>>;
    return {
      refs, master: { ...this.master }, actions, identityVersion: this.identityVersion,
      busy: this.current?.key, canPublish: !!this.master.accepted && !this.master.candidate && !this.current && requiredActions.every(id => !!actions[id].accepted),
      kind: this.bridge.kind
    };
  }

  setReference(slot: ReferenceSlot, ref: ReferenceImage) {
    this.stop();
    this.references = { ...this.references, [slot]: { ...ref, bytes: ref.bytes.slice() } };
    this.master = { status: "empty" };
    this.actions = this.emptyActions();
    this.changed();
  }

  clear() {
    this.stop();
    this.references = {};
    this.master = { status: "empty" };
    this.actions = this.emptyActions();
    this.changed();
  }

  async generateMaster() {
    const { threeView, front } = this.references;
    if (this.current || !threeView || !front) return false;
    const job = this.start("master");
    this.master = { status: "running", accepted: this.master.accepted };
    this.changed();
    try {
      const result = await this.bridge.createMaster({ references: { threeView, front }, signal: job.signal });
      if (this.current?.controller !== job) return false;
      if (!result?.candidateId || !result.previewSrc || result.provenance !== this.bridge.kind) throw new Error("invalid master");
      this.master = { status: "review", accepted: this.master.accepted, candidate: result };
      return true;
    } catch {
      if (this.current?.controller === job) this.master = { status: "failed", accepted: this.master.accepted };
      return false;
    } finally { this.end(job); }
  }

  acceptMaster() {
    const candidate = this.master.candidate;
    if (this.current || !candidate || this.master.status !== "review") return false;
    this.identityVersion += 1;
    this.master = { status: "accepted", accepted: candidate };
    this.actions = this.emptyActions();
    this.changed();
    return true;
  }

  async generateAction(id: ActionId) {
    const master = this.master.accepted;
    if (!master || this.current || this.master.candidate) return false;
    const identityVersion = this.identityVersion;
    const job = this.start(id);
    this.actions[id] = { status: "running", accepted: this.actions[id].accepted };
    this.changed();
    try {
      const result = await this.bridge.createAction({ master, identityVersion, actionId: id, signal: job.signal });
      if (this.current?.controller !== job || this.identityVersion !== identityVersion) return false;
      if (!result?.candidateId || result.identityVersion !== identityVersion || result.actionId !== id ||
          result.provenance !== this.bridge.kind || !validClip(result.clip)) throw new Error("invalid action");
      this.actions[id] = { status: "review", accepted: this.actions[id].accepted, candidate: result };
      return true;
    } catch {
      if (this.current?.controller === job) this.actions[id] = { status: "failed", accepted: this.actions[id].accepted };
      return false;
    } finally { this.end(job); }
  }

  acceptAction(id: ActionId) {
    const row = this.actions[id];
    if (this.current || this.master.candidate || row.status !== "review" || !row.candidate ||
      row.candidate.identityVersion !== this.identityVersion) return false;
    this.actions[id] = { status: "accepted", accepted: row.candidate };
    this.changed();
    return true;
  }

  discardMasterPreview() {
    if (this.current || !this.master.candidate) return;
    this.master = this.master.accepted ? { status: "accepted", accepted: this.master.accepted } : { status: "empty" };
    this.changed();
  }

  cancel() {
    const key = this.current?.key;
    if (!key) return;
    this.stop();
    if (key === "master") this.master = { status: "cancelled", accepted: this.master.accepted };
    else this.actions[key] = { status: "cancelled", accepted: this.actions[key].accepted };
    this.changed();
  }

  acceptedClips(): Pick<ActionAssets, ActionId> | undefined {
    if (!this.snapshot().canPublish || this.master.candidate) return undefined;
    return Object.fromEntries(requiredActions.map(id => [id, this.actions[id].accepted!.clip])) as Pick<ActionAssets, ActionId>;
  }

  private emptyActions(): Record<ActionId, Job<ActionCandidate>> {
    return { idle: { status: "empty" }, walk: { status: "empty" }, petted: { status: "empty" }, lifted: { status: "empty" } };
  }
  private start(key: "master" | ActionId): AbortController {
    const controller = new AbortController();
    this.current = { key, controller };
    return controller;
  }
  private end(job: AbortController) {
    if (this.current?.controller === job) { this.current = undefined; this.changed(); }
  }
  private stop() {
    const job = this.current;
    this.current = undefined;
    job?.controller.abort();
  }
  private changed() { this.listener(); }
}

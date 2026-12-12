import type { ActionAssets, ActionClip } from "./runtime.ts";

export const referenceSlots = ["threeView", "front"] as const;
export type ReferenceSlot = typeof referenceSlots[number];
export const requiredActions = ["idle", "walk", "petted", "lifted"] as const;
export type ActionId = typeof requiredActions[number];
export type JobStatus = "empty" | "running" | "review" | "accepted" | "quality" | "failed" | "cancelled";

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
  readonly qualityIssue?: string;
}
export interface ActionCandidate {
  readonly candidateId: string;
  readonly identityVersion: number;
  readonly actionId: ActionId;
  readonly clip: ActionClip;
  readonly provenance: "synthetic" | "gateway";
  readonly qualityIssue?: string;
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
  confirmMaster?(candidate: MasterCandidate): Promise<void>;
  discardMaster?(candidate: MasterCandidate): Promise<void>;
  confirmAction?(candidate: ActionCandidate): Promise<void>;
  publish?(master: MasterCandidate, clips: Readonly<Record<ActionId, ActionCandidate>>): Promise<string>;
  prune?(retain: ReadonlySet<string>): void;
}

interface Job<T> { status: JobStatus; candidate?: T; accepted?: T; error?: string; }
export class WizardFailure extends Error {}
function safeMessage(error: unknown) { return error instanceof WizardFailure ? error.message : undefined; }
type ChangeHandler = () => void;

function validClip(c: ActionClip | undefined): c is ActionClip {
  return !!c && Array.isArray(c.frames) && c.frames.length > 0 && c.frames.length <= 120 &&
    c.frames.every(x => typeof x === "string" && x.length > 0) &&
    Number.isFinite(c.fps) && c.fps > 0 && c.fps <= 60 && typeof c.loop === "boolean";
}

export class Wizard {
  private bridge: WizardBridge;
  private references: Partial<Record<ReferenceSlot, ReferenceImage>> = {};
  private master: Job<MasterCandidate> = { status: "empty" };
  private actions = this.emptyActions();
  private identityVersion = 0;
  private current?: { key: "master" | "publish" | ActionId; controller: AbortController; cancellable: boolean };
  private listener: ChangeHandler = () => {};

  constructor(bridge: WizardBridge) { this.bridge = bridge; }
  onChange(listener: ChangeHandler) { this.listener = listener; }
  use(bridge: WizardBridge) { this.bridge = bridge; this.clear(); }

  snapshot() {
    const refs = Object.fromEntries(referenceSlots.flatMap(slot => {
      const r = this.references[slot];
      return r ? [[slot, { name: r.name, previewSrc: r.previewSrc }]] : [];
    })) as Partial<Record<ReferenceSlot, { name: string; previewSrc: string }>>;
    const actions = Object.fromEntries(requiredActions.map(id => [id, { ...this.actions[id] }])) as Record<ActionId, Job<ActionCandidate>>;
    return {
      refs, master: { ...this.master }, actions, identityVersion: this.identityVersion,
      busy: this.current?.key, canCancel: this.current?.cancellable === true, canPublish: !!this.master.accepted && !this.master.candidate && !this.current && requiredActions.every(id => !!actions[id].accepted),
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
      this.master = { status: result.qualityIssue ? "quality" : "review", accepted: this.master.accepted,
        candidate: result, error: result.qualityIssue };
      return !result.qualityIssue;
    } catch (error) {
      if (this.current?.controller === job) this.master = { status: "failed", accepted: this.master.accepted, error: safeMessage(error) };
      return false;
    } finally { this.end(job); }
  }

  async acceptMaster() {
    const candidate = this.master.candidate;
    if (this.current || !candidate || this.master.status !== "review") return false;
    const job = this.start("master", false);
    this.changed();
    try {
      await this.bridge.confirmMaster?.(candidate);
      if (this.current?.controller !== job) return false;
      this.identityVersion += 1;
      this.master = { status: "accepted", accepted: candidate };
      this.actions = this.emptyActions();
      return true;
    } catch (error) {
      if (this.current?.controller === job) this.master = { ...this.master, error: safeMessage(error) };
      return false;
    } finally { this.end(job); }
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
      this.actions[id] = { status: result.qualityIssue ? "quality" : "review", accepted: this.actions[id].accepted,
        candidate: result, error: result.qualityIssue };
      return !result.qualityIssue;
    } catch (error) {
      if (this.current?.controller === job) this.actions[id] = { status: "failed", accepted: this.actions[id].accepted, error: safeMessage(error) };
      return false;
    } finally { this.end(job); }
  }

  async acceptAction(id: ActionId) {
    const row = this.actions[id];
    const candidate = row.candidate;
    if (this.current || this.master.candidate || row.status !== "review" || !candidate ||
      candidate.identityVersion !== this.identityVersion) return false;
    const job = this.start(id, false);
    this.changed();
    try {
      await this.bridge.confirmAction?.(candidate);
      if (this.current?.controller !== job) return false;
      this.actions[id] = { status: "accepted", accepted: candidate };
      return true;
    } catch (error) {
      if (this.current?.controller === job) this.actions[id] = { ...row, error: safeMessage(error) };
      return false;
    } finally { this.end(job); }
  }

  async discardMasterPreview() {
    const candidate = this.master.candidate;
    if (this.current || !candidate) return;
    const job = this.start("master");
    this.changed();
    try {
      await this.bridge.discardMaster?.(candidate);
      if (this.current?.controller !== job) return;
      this.master = this.master.accepted ? { status: "accepted", accepted: this.master.accepted } : { status: "empty" };
    } catch (error) {
      if (this.current?.controller === job) this.master = { ...this.master, error: safeMessage(error) };
    } finally { this.end(job); }
  }

  cancel() {
    const key = this.current?.key;
    if (!key || key === "publish" || !this.current?.cancellable) return;
    this.stop();
    if (key === "master") this.master = { status: "cancelled", accepted: this.master.accepted };
    else this.actions[key] = { status: "cancelled", accepted: this.actions[key].accepted };
    this.changed();
  }

  acceptedClips(): Pick<ActionAssets, ActionId> | undefined {
    if (!this.snapshot().canPublish || this.master.candidate) return undefined;
    return Object.fromEntries(requiredActions.map(id => [id, this.actions[id].accepted!.clip])) as Pick<ActionAssets, ActionId>;
  }

  async publishCurrent() {
    const accepted = this.acceptedClips();
    const master = this.master.accepted;
    if (!accepted || !master || this.current) return undefined;
    if (!this.bridge.publish) return { clips: accepted, kind: this.bridge.kind, version: undefined };
    const clips = Object.fromEntries(requiredActions.map(id => [id, this.actions[id].accepted!])) as Record<ActionId, ActionCandidate>;
    const job = this.start("publish", false);
    this.changed();
    try {
      const version = await this.bridge.publish(master, clips);
      if (this.current?.controller !== job) return undefined;
      return { clips: accepted, kind: this.bridge.kind, version };
    } finally { this.end(job); }
  }

  private emptyActions(): Record<ActionId, Job<ActionCandidate>> {
    return { idle: { status: "empty" }, walk: { status: "empty" }, petted: { status: "empty" }, lifted: { status: "empty" } };
  }
  private start(key: "master" | "publish" | ActionId, cancellable = true): AbortController {
    const controller = new AbortController();
    this.current = { key, controller, cancellable };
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

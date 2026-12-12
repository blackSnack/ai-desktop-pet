export type Pose = "idle" | "walk" | "petted" | "lifted" | "landed";
export interface ActionClip { frames: readonly string[]; fps: number; loop: boolean }
export type ActionAssets = Readonly<Record<Pose, ActionClip>>;
export interface Point { x: number; y: number }
export interface Bounds { width: number; height: number; halfWidth: number; halfHeight: number }
export interface StageSnapshot extends Point { pose: Pose; frame: string; facing: -1 | 1 }

type Gesture = { id: number; origin: Point; offset: Point; dragging: boolean };
const DRAG_DISTANCE = 7;

export class Runtime {
  private cursor: Point | null = null;
  private gesture: Gesture | null = null;
  private pose: Pose = "idle";
  private age = 0;
  private face: -1 | 1 = 1;
  private following = false;
  private position: Point;
  private bounds: Bounds;
  private readonly actions: ActionAssets;

  constructor(actions: ActionAssets, bounds: Bounds, start: Point) {
    this.actions = actions;
    for (const pose of ["idle", "walk", "petted", "lifted", "landed"] as const) {
      const c = actions[pose];
      if (!c?.frames.length || !Number.isFinite(c.fps) || c.fps <= 0) throw new Error("Missing or invalid action: " + pose);
    }
    this.bounds = bounds;
    this.position = this.clamp(start);
  }

  resize(bounds: Bounds) { this.bounds = bounds; this.position = this.clamp(this.position); }
  setFollowing(on: boolean) { this.following = on; }
  setCursor(p: Point | null) { this.cursor = p; }

  press(id: number, p: Point): boolean {
    if (this.gesture || !this.hit(p)) return false;
    this.gesture = { id, origin: p, offset: { x: p.x - this.position.x, y: p.y - this.position.y }, dragging: false };
    return true;
  }

  move(id: number, p: Point) {
    const g = this.gesture;
    if (g && g.id !== id) return;
    this.cursor = p;
    if (!g) return;
    if (!g.dragging && Math.hypot(p.x - g.origin.x, p.y - g.origin.y) < DRAG_DISTANCE) return;
    g.dragging = true;
    const x = p.x - g.offset.x;
    if (Math.abs(x - this.position.x) >= 1) this.face = x > this.position.x ? 1 : -1;
    this.position = this.clamp({ x, y: p.y - g.offset.y });
    this.transition("lifted");
  }

  release(id: number, p: Point) {
    const g = this.gesture;
    if (!g || g.id !== id) return;
    this.move(id, p);
    this.gesture = null;
    if (g.dragging) this.transition("landed");
    else if (this.hit(p)) this.transition("petted");
  }

  cancel(id: number) {
    if (this.gesture?.id !== id) return;
    const wasDragging = this.gesture.dragging;
    this.gesture = null;
    if (wasDragging) this.transition("landed");
  }

  tick(elapsedMs: number): StageSnapshot {
    const elapsed = Number.isFinite(elapsedMs) ? Math.min(50, Math.max(0, elapsedMs)) : 0;
    this.age += elapsed;
    const clip = this.actions[this.pose];
    const held = this.pose === "petted" || this.pose === "landed";
    if (this.pose === "landed" && !this.gesture) {
      this.position = this.clamp({ x: this.position.x, y: this.position.y + 380 * elapsed / 1000 });
    }
    const landingInProgress = this.pose === "landed" && this.position.y < this.clamp({ x: 0, y: this.bounds.height }).y;
    if (!this.gesture && !landingInProgress && (!held || this.age >= 1000 * clip.frames.length / clip.fps)) {
      const d = this.cursor && this.following ? this.clamp(this.cursor).x - this.position.x : 0;
      if (Math.abs(d) > 4) {
        this.face = d > 0 ? 1 : -1;
        this.position = this.clamp({ x: this.position.x + this.face * Math.min(Math.abs(d), 125 * elapsed / 1000), y: this.position.y });
        this.transition("walk");
      } else this.transition("idle");
    }
    return this.snapshot();
  }

  snapshot(): StageSnapshot {
    const clip = this.actions[this.pose];
    const frame = Math.floor(this.age * clip.fps / 1000);
    const index = clip.loop ? frame % clip.frames.length : Math.min(frame, clip.frames.length - 1);
    return { ...this.position, pose: this.pose, facing: this.face, frame: clip.frames[index]! };
  }

  private transition(pose: Pose) { if (this.pose !== pose) { this.pose = pose; this.age = 0; } }
  private hit(p: Point) {
    const { halfWidth, halfHeight } = this.bounds;
    return halfWidth > 0 && halfHeight > 0 && Math.hypot((p.x - this.position.x) / halfWidth, (p.y - this.position.y) / halfHeight) <= 1;
  }
  private clamp(p: Point): Point {
    function clamp(v: number, margin: number, size: number) {
      const edge = Math.min(margin, size / 2);
      return Math.max(edge, Math.min(size - edge, v));
    }
    return { x: clamp(p.x, this.bounds.halfWidth, this.bounds.width), y: clamp(p.y, this.bounds.halfHeight, this.bounds.height) };
  }
}

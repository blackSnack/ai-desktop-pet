// An opt-in, single-flight scheduler. It polls native only while enabled,
// visible and interaction-free. Native separately enforces all its own gates.
export type FollowFrame = { state: "stopped" | "idle" | "hold" }
  | { state: "move"; facing: -1 | 0 | 1 };

export interface PollClock {
  schedule(callback: () => void, delayMs: number): number;
  cancel(handle: number): void;
}

export class OverlayPoll {
  private epoch = 0;
  private running = false;
  private visible = false;
  private paused = false;
  private waiting = false;
  private timer: number | undefined;
  private readonly clock: PollClock;
  private readonly tick: () => Promise<FollowFrame>;
  private readonly frame: (frame: FollowFrame) => void;
  private readonly delayMs: number;
  constructor(clock: PollClock, tick: () => Promise<FollowFrame>,
    frame: (frame: FollowFrame) => void, delayMs = 50) {
    this.clock = clock; this.tick = tick; this.frame = frame; this.delayMs = delayMs;
  }

  update(running: boolean, visible: boolean, paused: boolean) {
    if (this.running === running && this.visible === visible && this.paused === paused) return;
    this.running = running;
    this.visible = visible;
    this.paused = paused;
    this.epoch++;
    if (this.timer !== undefined) this.clock.cancel(this.timer);
    this.timer = undefined;
    this.queue();
  }

  private queue() {
    if (!this.running || !this.visible || this.paused || this.waiting || this.timer !== undefined) return;
    const generation = this.epoch;
    this.timer = this.clock.schedule(() => {
      if (generation !== this.epoch) return;
      this.timer = undefined;
      void this.run(generation);
    }, this.delayMs);
  }

  private async run(generation: number) {
    this.waiting = true;
    try {
      const result = await this.tick();
      if (generation !== this.epoch) return;
      if (result.state === "stopped") this.update(false, this.visible, this.paused);
      this.frame(result);
    } catch {
      if (generation !== this.epoch) return;
      this.update(false, this.visible, this.paused);
      this.frame({ state: "stopped" });
    } finally {
      this.waiting = false;
      this.queue();
    }
  }
}

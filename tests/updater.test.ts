import assert from "node:assert/strict";
import test from "node:test";
import { desktopUpdateController } from "../src/updater.ts";

test("browser preview never checks or installs", async () => {
  const states: string[] = [];
  const controls = desktopUpdateController(undefined, x => states.push(x.state), () => true);
  await controls.start(); await controls.check(); await controls.install();
  assert.deepEqual(states, ["disabled"]);
});

test("preview reads native version but does not check release feed", async () => {
  const calls: string[] = [], versions: (string | undefined)[] = [];
  const controls = desktopUpdateController(async <T>(cmd: string) => {
    calls.push(cmd);
    return { version: "0.1.0", updatesEnabled: false } as T;
  }, x => versions.push(x.current), () => true);
  await controls.start(); await controls.start(); await controls.check();
  assert.deepEqual(calls, ["installed_version"]);
  assert.deepEqual(versions, ["0.1.0"]);
});

test("enabled startup checks once, never installs by itself, and shows notes", async () => {
  const calls: string[] = [], states: unknown[] = [];
  const controls = desktopUpdateController(async <T>(cmd: string, args?: Record<string, unknown>) => {
    calls.push(cmd);
    switch (cmd) {
      case "installed_version": return { version: "0.1.0", updatesEnabled: true } as T;
      case "check_desktop_update": return { state: "available", version: "0.1.1", notes: "<script>notes</script>" } as T;
      default:
        assert.deepEqual(args, { version: "0.1.1" });
        return undefined as T;
    }
  }, x => states.push(x), () => true);
  await controls.start(); await controls.start();
  assert.deepEqual(calls, ["installed_version", "check_desktop_update"]);
  assert.deepEqual(states.at(-1), { state: "available", current: "0.1.0", version: "0.1.1", notes: "<script>notes</script>" });
  await controls.install();
  assert.deepEqual(calls, ["installed_version", "check_desktop_update", "install_desktop_update"]);
  assert.deepEqual(states.at(-1), { state: "handoff", current: "0.1.0", message: undefined });
  await controls.install();
  assert.equal(calls.length, 3);
});

test("install waits until user finishes their active work", async () => {
  let safe = false;
  const calls: string[] = [];
  const controls = desktopUpdateController(async <T>(cmd: string) => {
    calls.push(cmd);
    return (cmd === "installed_version" ? { version:"0.1.0", updatesEnabled: true }
      : cmd === "check_desktop_update" ? { state: "available", version: "0.1.1", notes: "" } : undefined) as T;
  }, () => {}, () => safe);
  await controls.start(); await controls.install();
  assert.equal(calls.length, 2);
  safe = true;
  await controls.install();
  assert.equal(calls.at(-1), "install_desktop_update");
});

test("a failed check can be retried and latest state never calls install", async () => {
  const states: string[] = [];
  let checks = 0;
  const controls = desktopUpdateController(async <T>(cmd: string) => {
    if (cmd === "installed_version") return { version: "0.1.0", updatesEnabled: true } as T;
    assert.equal(cmd, "check_desktop_update");
    if (++checks === 1) throw "update-check-failed";
    return { state: "current" } as T;
  }, x => states.push(x.state), () => true);
  await controls.start(); await controls.check(); await controls.install();
  assert.equal(checks, 2);
  assert.deepEqual(states, ["ready", "checking", "failed", "checking", "current"]);
});

test("a second check can't race the first; failed install needs a fresh check", async () => {
  const calls: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let checkStarted!: () => void;
  const entered = new Promise<void>(resolve => { checkStarted = resolve; });
  const controls = desktopUpdateController(async <T>(cmd: string) => {
    calls.push(cmd);
    if (cmd === "installed_version") return { version: "0.1.0", updatesEnabled: true } as T;
    if (cmd === "install_desktop_update") throw "update-install-failed";
    checkStarted(); await wait;
    return { state: "available", version: "0.1.1", notes: "" } as T;
  }, () => {}, () => true);
  const task = controls.start();
  await entered; await controls.check(); await controls.install();
  assert.deepEqual(calls, ["installed_version", "check_desktop_update"]);
  release(); await task; await controls.install(); await controls.install();
  assert.deepEqual(calls, ["installed_version", "check_desktop_update", "install_desktop_update"]);
});

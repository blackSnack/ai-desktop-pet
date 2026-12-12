import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Wizard, requiredActions } from "../src/wizard.ts";
import type { ActionCandidate, MasterCandidate, ReferenceImage, WizardBridge } from "../src/wizard.ts";

const t: ReferenceImage = { name: "t.png", mimeType: "image/png", bytes: new Uint8Array([9, 8]), previewSrc: "blob:three" };
const f: ReferenceImage = { name: "f.png", mimeType: "image/png", bytes: new Uint8Array([2, 1]), previewSrc: "blob:front" };
const master: MasterCandidate = { candidateId: "m", previewSrc: "/demo/idle.svg", provenance: "synthetic" };
function bridge(overrides: Partial<WizardBridge> = {}): WizardBridge {
  return {
    kind: "synthetic",
    async createMaster({ references }) {
      assert.deepEqual([...references.threeView.bytes], [9, 8]);
      assert.deepEqual([...references.front.bytes], [2, 1]);
      return master;
    },
    async createAction({ master: accepted, identityVersion, actionId }) {
      assert.equal(accepted.candidateId, master.candidateId);
      return { candidateId: actionId, identityVersion, actionId, provenance: "synthetic",
        clip: { frames: ["/demo/" + actionId + ".svg"], fps: 2, loop: true } };
    },
    ...overrides
  };
}
async function ready(overrides = {}) {
  const w = new Wizard(bridge(overrides)); w.setReference("threeView", t); w.setReference("front", f);
  assert.equal(await w.generateMaster(), true); assert.equal(await w.acceptMaster(), true); return w;
}
async function complete(w: Wizard) {
  for (const id of requiredActions) { assert.equal(await w.generateAction(id), true); assert.equal(await w.acceptAction(id), true); }
}
test("double references required and confirmation gates actions", async () => {
  let sent = 0;
  const w = new Wizard(bridge({createMaster: async () => { sent++; return master; }}));
  w.setReference("threeView", t); assert.equal(await w.generateMaster(), false); assert.equal(sent, 0);
  w.setReference("front", f); assert.equal(await w.generateMaster(), true);
  assert.equal(w.snapshot().master.status, "review");
  assert.equal(await w.generateAction("idle"), false);
  assert.equal(await w.acceptMaster(), true);
  assert.equal(await w.generateAction("idle"), true);
  assert.equal(w.snapshot().actions.idle.status, "review");
  assert.equal(w.acceptedClips(), undefined);
});
test("four explicit confirmations gate the runtime clip set", async () => {
  const w = await ready(); await complete(w);
  assert.deepEqual(Object.keys(w.acceptedClips()!), [...requiredActions]);
});
test("single action retry failure retains all confirmed clips", async () => {
  const g = bridge(); let fail = false;
  const w = await ready({ createAction: async r => { if (fail && r.actionId === "walk") throw new Error("offline"); return g.createAction(r); }});
  await complete(w); const before = w.acceptedClips(); fail = true;
  assert.equal(await w.generateAction("walk"), false);
  assert.equal(w.snapshot().actions.walk.status, "failed");
  assert.deepEqual(w.acceptedClips(), before);
});
test("late result after cancel cannot replace newer action", async () => {
  const g = bridge(); let settle: (v: ActionCandidate) => void = () => {}; let queued = false;
  const w = await ready({ createAction: req => {
    if (queued) return g.createAction(req);
    return new Promise(resolve => { queued = true; settle = resolve; });
  }});
  const pending = w.generateAction("walk"); assert.equal(w.snapshot().busy, "walk");
  assert.equal(await w.generateAction("idle"), false);
  w.cancel(); assert.equal(w.snapshot().actions.walk.status, "cancelled");
  assert.equal(await w.generateAction("walk"), true); assert.equal(await w.acceptAction("walk"), true);
  settle({ candidateId: "late", actionId: "walk", identityVersion: 1, provenance: "synthetic", clip: { frames: ["bad"], fps: 1, loop: true }});
  assert.equal(await pending, false);
  assert.equal(w.snapshot().actions.walk.accepted?.candidateId, "walk");
});
test("new references abort obsolete master and retain the other slot", async () => {
  let settle: (v: MasterCandidate) => void = () => {};
  const w = new Wizard(bridge({ createMaster: () => new Promise(resolve => { settle = resolve; }) }));
  w.setReference("threeView", t); w.setReference("front", f);
  const old = w.generateMaster();
  w.setReference("front", { ...f, name: "replaced.png" });
  settle(master);
  assert.equal(await old, false);
  assert.equal(w.snapshot().refs.threeView?.name, "t.png");
  assert.equal(w.snapshot().refs.front?.name, "replaced.png");
  assert.equal(w.snapshot().master.status, "empty");
  assert.equal(await w.acceptMaster(), false);
});
test("unconfirmed replacement cannot publish; discarding it retains actions", async () => {
  const w = await ready(); await complete(w);
  assert.equal(await w.generateMaster(), true);
  assert.equal(w.acceptedClips(), undefined);
  await w.discardMasterPreview(); assert.ok(w.acceptedClips());
  assert.equal(await w.generateMaster(), true); assert.equal(await w.acceptMaster(), true);
  assert.equal(w.snapshot().identityVersion, 2);
  assert.equal(w.snapshot().actions.walk.status, "empty");
  assert.equal(w.acceptedClips(), undefined);
});
test("rejects mismatched action, invalid clip and fake provenance", async () => {
  const g = bridge(); let bad = "id";
  const w = await ready({ createAction: async req => {
    const original = await g.createAction(req);
    if (bad === "id") return { ...original, actionId: "walk" };
    if (bad === "frames") return { ...original, clip: { ...original.clip, frames: [] } };
    return { ...original, provenance: "gateway" };
  }});
  assert.equal(await w.generateAction("idle"), false); bad = "frames";
  assert.equal(await w.generateAction("idle"), false); bad = "source";
  assert.equal(await w.generateAction("idle"), false);
  assert.equal(await w.acceptAction("idle"), false);
});
test("native confirmation failures never unlock action generation", async () => {
  const w = new Wizard(bridge({ confirmMaster: async () => { throw new Error("not approved"); }}));
  w.setReference("threeView", t); w.setReference("front", f);
  assert.equal(await w.generateMaster(), true);
  assert.equal(await w.acceptMaster(), false);
  assert.equal(w.snapshot().master.status, "review");
  assert.equal(await w.generateAction("idle"), false);
});
test("decoded but unusable previews cannot be accepted, old actions stay usable", async () => {
  const b = bridge(); let empty = false;
  const w = await ready({ createAction: async r => empty ? {...await b.createAction(r),qualityIssue:"没有透明背景"} : b.createAction(r) });
  await complete(w); const before = w.acceptedClips(); empty = true;
  assert.equal(await w.generateAction("petted"), false);
  assert.equal(w.snapshot().actions.petted.status, "quality");
  assert.ok(w.snapshot().actions.petted.candidate);
  assert.equal(await w.acceptAction("petted"), false);
  assert.deepEqual(w.acceptedClips(), before);
});
test("publishing submits only explicitly confirmed candidate IDs and keeps old in-memory set on write failure", async () => {
  let shouldFail = true;
  let called = 0;
  let confirms: string[] = [];
  const w = await ready({
    async confirmAction(c) { confirms.push(c.candidateId); },
    async publish(m,clips) {
      called++; assert.equal(m.candidateId, "m");
      assert.deepEqual(Object.values(clips).map(x=>x.candidateId), [...requiredActions]);
      if (shouldFail) throw Error("disk");
      return "p-test-native-123";
    }
  });
  assert.equal(await w.publishCurrent(), undefined); assert.equal(called,0);
  await complete(w); assert.deepEqual(confirms,[...requiredActions]);
  const expected = w.acceptedClips();
  await assert.rejects(w.publishCurrent(), /disk/);
  assert.deepEqual(w.acceptedClips(),expected);
  shouldFail = false;
  assert.equal((await w.publishCurrent())?.version, "p-test-native-123");
});

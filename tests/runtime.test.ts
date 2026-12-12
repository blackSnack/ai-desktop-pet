import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Runtime } from "../src/runtime.ts";
import type { ActionAssets, Pose } from "../src/runtime.ts";
const assets = Object.fromEntries((["idle", "walk", "petted", "lifted", "landed"] as Pose[]).map((p) => [p, { frames: [p+"1", p+"2"], fps: 10, loop: p==="idle" || p==="walk" }])) as unknown as ActionAssets;
const create = () => new Runtime(assets,{width:200,height:100,halfWidth:15,halfHeight:12},{x:80,y:88});
test("outside miss and small movement pets only on release", () => {
  const r=create(); assert.equal(r.press(1,{x:10,y:15}),false);
  assert.equal(r.press(1,{x:80,y:85}),true); r.move(1,{x:83,y:85});
  assert.equal(r.snapshot().pose,"idle"); r.release(1,{x:83,y:85});
  assert.equal(r.tick(50).pose,"petted"); for(let i=0;i<3;i++)r.tick(50);
  assert.equal(r.snapshot().pose,"idle");
});
test("follow is opt-in and walks toward cursor", () => {
  const r=create(); r.setCursor({x:25,y:50}); assert.equal(r.tick(40).x,80);
  r.setFollowing(true); assert.equal(r.tick(40).pose,"walk");
  assert.equal(r.snapshot().facing,-1); assert.equal(r.snapshot().x,75);
  r.setCursor(null); assert.equal(r.tick(40).pose,"idle");
});
test("drag captures one pointer, clamps bounds and lands", () => {
  const r=create(); r.press(1,{x:80,y:88}); r.move(2,{x:300,y:-3});
  assert.equal(r.snapshot().pose,"idle"); r.move(1,{x:300,y:-3});
  assert.equal(r.snapshot().x,185); assert.equal(r.snapshot().y,12);
  assert.equal(r.snapshot().pose,"lifted");
  r.release(1,{x:300,y:-3}); assert.equal(r.snapshot().pose,"landed");
  for(let i=0;i<10;i++)r.tick(50);
  assert.equal(r.snapshot().y,88); assert.equal(r.snapshot().pose,"idle");
});
test("pointer cancellation lands without petting", () => {
  const r=create();r.press(1,{x:80,y:88});r.move(1,{x:88,y:48});r.cancel(1);
  assert.equal(r.snapshot().pose,"landed");
  r.release(1,{x:88,y:48}); assert.equal(r.snapshot().pose,"landed");
});
test("reduced window clamps and missing action rejects", () => {
  const r=create();r.resize({width:8,height:8,halfWidth:15,halfHeight:12});
  assert.equal(r.snapshot().x,4);assert.equal(r.snapshot().y,4);
  const bad={...assets,idle:{...assets.idle,frames:[]}};
  assert.throws(()=>new Runtime(bad,{width:8,height:8,halfWidth:3,halfHeight:3},{x:4,y:4}),/invalid action/);
});

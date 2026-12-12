import { strict as assert } from "node:assert";
import { test } from "node:test";
import { applyNativeProfile, clearNativeProfile, nativeImageBridge, readNativePackage } from "../src/native-bridge.ts";
import type { NativeInvoke, SessionProfile } from "../src/native-bridge.ts";

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=";
const ref = (bytes: number[]) => ({name: "local.png", mimeType: "image/png", bytes: new Uint8Array(bytes), previewSrc: "blob:local"});

test("profile is explicit; a native master receives exactly two picked references, then only its ID is reused", async () => {
  const calls: [string,Record<string,unknown>][] = [];
  const port: NativeInvoke = async <T>(name: string, args: Record<string,unknown>): Promise<T> => {
    calls.push([name,args]); return {id: args.ticket, frames: name === "request_native_action" ? [pixel,pixel] : [pixel]} as T;
  };
  const b = nativeImageBridge(port);
  assert.equal(calls.length, 0);
  const authorization: SessionProfile = {
    protocol: "magpie", apiRoot: "http://127.0.0.1:8080/v1", model: "synthetic/model", credential: null, allowPrivateHttp: false
  };
  await applyNativeProfile(port, authorization);
  assert.equal(calls[0][0], "set_image_profile");
  const signal = new AbortController().signal;
  const master = await b.createMaster({references: {threeView:ref([1,2]),front:ref([3,4])},signal});
  assert.equal(master.provenance, "gateway"); assert.ok(master.previewSrc.startsWith("blob:"));
  assert.deepEqual(calls[1][1].refs, {
    threeView:{mimeType:"image/png",data:"AQI="},front:{mimeType:"image/png",data:"AwQ="}
  });
  assert.equal("profile" in calls[1][1],false);
  await b.confirmMaster!(master);
  const walk = await b.createAction({master,signal,identityVersion:7,actionId:"walk"});
  assert.deepEqual(calls.map(x=>x[0]),["set_image_profile","request_native_master","confirm_native_master","request_native_action"]);
  assert.equal(calls[3][1].masterId,master.candidateId);assert.equal(calls[3][1].action,"walk");
  assert.equal("refs" in calls[3][1],false);assert.equal(walk.identityVersion,7);assert.equal(walk.clip.frames.length,2);
  b.prune!(new Set());
  await clearNativeProfile(port);assert.equal(calls.at(-1)?.[0],"clear_image_profile");
});

test("native result with the wrong job ID or no bytes is never a preview", async () => {
  const b = nativeImageBridge((async () => ({id:"unrelated",frames:[""]})) as NativeInvoke);
  await assert.rejects(b.createMaster({ references:{threeView:ref([1]),front:ref([2])}, signal:new AbortController().signal }), /未完成/);
});

test("abort marks native ticket and rejects late results, no second generation", async () => {
  const calls: string[] = []; let settle: () => void = () => {};
  const b = nativeImageBridge(<T>(name: string, args: Record<string,unknown>) => {
    calls.push(name);
    if (name === "abort_image_job") return Promise.resolve(undefined as T);
    return new Promise<T>(resolve=>{settle=()=>resolve({id:args.ticket,frames:[pixel]} as T);});
  });
  const a = new AbortController();
  const pending = b.createMaster({references:{threeView:ref([1]),front:ref([2])},signal:a.signal});
  a.abort(); settle();
  await assert.rejects(pending,/已取消/);
  assert.equal(calls.filter(x=>x==="request_native_master").length,1); assert.ok(calls.includes("abort_image_job"));
});
test("known quality rejection is preview-only and one attachment is enough for unusable walk", async () => {
  const b = nativeImageBridge((async (_name: string,args: Record<string,unknown>) =>
    ({id:args.ticket,frames:[pixel],qualityIssue:"walk-panels-invalid"})) as NativeInvoke);
  const x = await b.createAction({master:{candidateId:"m",previewSrc:"blob:m",provenance:"gateway"},
    identityVersion:1,actionId:"walk", signal:new AbortController().signal});
  assert.equal(x.clip.frames.length,1); assert.ok(x.qualityIssue?.includes("两张"));
  b.prune!(new Set());
});

test("stored package binds approved IDs only; reopen needs no model profile", async () => {
  const calls: [string,Record<string,unknown>][] = [];
  const b = nativeImageBridge(<T>(name: string,args: Record<string,unknown>) => {
    calls.push([name,args]); return Promise.resolve((name === "publish_native_package" ? "p-2026-package-000" : undefined) as T);
  });
  const master = { candidateId:"m-approved",previewSrc:"blob:m",provenance:"gateway" as const };
  const make = <A extends "idle" | "walk" | "petted" | "lifted">(actionId: A) => ({
    candidateId:"approved-"+actionId, actionId, identityVersion:1, provenance:"gateway" as const,
    clip:{frames:["blob:frame"],fps:1,loop:true}
  });
  const clips = {idle:make("idle"),walk:make("walk"),petted:make("petted"),lifted:make("lifted")};
  await b.confirmAction!(clips.walk);
  assert.equal(await b.publish!(master,clips),"p-2026-package-000");
  assert.deepEqual(calls, [
    ["confirm_native_action",{candidateId:"approved-walk",action:"walk"}],
    ["publish_native_package",{masterId:"m-approved",clipIds:{idle:"approved-idle",walk:"approved-walk",petted:"approved-petted",lifted:"approved-lifted"}}]
  ]);
  let loadCalls = 0;
  const read = await readNativePackage(<T>(name: string,args: Record<string,unknown>) => {
    loadCalls++; assert.equal(name,"load_native_package");assert.deepEqual(args,{});
    return Promise.resolve({version:"p-2026-package-000",restoredPrevious:true,actions:{idle:[pixel],walk:[pixel,pixel],petted:[pixel],lifted:[pixel]}} as T);
  });
  assert.equal(loadCalls,1); assert.equal(read?.restoredPrevious,true);
  assert.equal(read?.clips.walk.frames.length,2);assert.ok(read?.clips.walk.frames.every(url=>url.startsWith("blob:")));
  read?.release();
});

test("incomplete or invalid stored response never replaces runtime", async () => {
  await assert.rejects(readNativePackage((async () => ({version:"p-2026-package-000",restoredPrevious:false,actions:{idle:[pixel]}})) as NativeInvoke), /校验失败/);
  const none = await readNativePackage((async () => null) as NativeInvoke);
  assert.equal(none,undefined);
});

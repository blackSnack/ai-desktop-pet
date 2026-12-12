import assert from "node:assert/strict";
import { test } from "node:test";
import { CatalogRequest, catalogError, modelGroups } from "../src/model-catalog-ui.ts";
import type { CatalogProfile } from "../src/model-catalog-ui.ts";
import type { NativeInvoke } from "../src/native-bridge.ts";

const profile = (apiRoot = "http://127.0.0.1:1234/v1"): CatalogProfile =>
  ({ protocol: "magpie", apiRoot, credential: "synthetic-only", allowPrivateHttp: false });
const group = {id:"route-group/pet",label:"宠物图组",provider:null,isGroup:true,verified:true};
const direct = {id:"fixture/pet",label:"图像编辑",provider:"fixture",isGroup:false,verified:true};

test("only explicit route group and provider metadata groups models", () => {
  const unknown = {...direct,id:"other",provider:null};
  const result = modelGroups([group,direct,unknown]);
  assert.deepEqual(result.groups.get("路由组"),[group]);
  assert.deepEqual(result.groups.get("fixture"),[direct]);
  assert.deepEqual(result.plain,[unknown]);
});

test("stale gateway response and credential are discarded", async () => {
  const gate = new CatalogRequest();
  let resolve!: (value: unknown) => void;
  const old = profile();
  const first: NativeInvoke = (cmd, args) => {
    assert.equal(cmd,"list_image_models");
    assert.equal(args.profile,old);
    return new Promise(r=> { resolve=r; });
  };
  const inflight = gate.load(first, old);
  gate.invalidate();
  const updated = profile("http://127.0.0.1:5678/v1");
  const second: NativeInvoke = async <T>() => ({models:[group], incomplete:false}) as T;
  assert.deepEqual(await gate.load(second,updated),{result:{models:[group],incomplete:false}});
  resolve({models:[direct],incomplete:false});
  assert.equal(await inflight,undefined);
  assert.equal(old.credential,null);
  assert.equal(updated.credential,null);
});

test("safe authentication, empty and old-gateway outcomes", async () => {
  const request = new CatalogRequest();
  const reject = (error:string): NativeInvoke => async () => { throw error; };
  assert.match((await request.load(reject("authentication"),profile()))?.error ?? "",/凭据/);
  assert.match((await request.load(reject("catalog-unsupported"),profile()))?.error ?? "",/手动/);
  assert.equal(catalogError("arbitrary server data").includes("arbitrary"),false);
  const empty: NativeInvoke = async <T>() => ({models:[],incomplete:true}) as T;
  assert.deepEqual(await request.load(empty,profile()),{result:{models:[],incomplete:true}});
});
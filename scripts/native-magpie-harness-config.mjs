import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

// Renderers may share a WebView2 browser. Pass these once to the test process
// so the programmatically-created pet and the main WebView get the same options.
export function harnessBrowserArgs(port) {
  assert.ok(Number.isInteger(port) && port > 1023 && port <= 65535);
  return "--remote-debugging-address=127.0.0.1 --remote-debugging-port="+port+
    " --disable-background-networking --disable-component-update --disable-features=msWebOOUI,msPdfOOUI";
}

export function harnessConfig(base, dataDirectory, port) {
  assert.ok(Number.isInteger(port) && port > 1023 && port <= 65535);
  assert.ok(isAbsolute(dataDirectory), "Use a separate absolute WebView2 data directory");
  assert.deepEqual(base.app.windows.map(w => w.label), ["main"]);
  return {
    identifier: "io.github.blacksnack.ai-desktop-pet-ci-harness",
    productName: "AI Desktop Pet CI Harness",
    app: { windows: [{
      ...base.app.windows[0], title: "AI Desktop Pet CI Harness"
    }] },
    bundle: { active: false, createUpdaterArtifacts: false }
  };
}

async function makeConfig(root) {
  assert.ok(process.platform==="win32" && process.env.GITHUB_ACTIONS==="true" &&
    process.env.RUNNER_ENVIRONMENT==="github-hosted" && process.env.RUNNER_TEMP,
    "The harness is restricted to disposable GitHub-hosted Windows");
  const temp=await realpath(process.env.RUNNER_TEMP);
  const target=await realpath(root);
  assert.match(relative(temp,target),/^pet-native-harness-[0-9a-f]{32}$/i);
  const base=JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json",import.meta.url),"utf8"));
  const dir=join(target,"webview-profile");
  await mkdir(dir,{recursive:false});
  const reservation=createServer();
  await new Promise((ok,fail)=>{reservation.once("error",fail);reservation.listen(0,"127.0.0.1",ok);});
  const port=reservation.address().port;
  await new Promise((ok,fail)=>reservation.close(error=>error?fail(error):ok()));
  await writeFile(join(target,"tauri-harness.json"),JSON.stringify(harnessConfig(base,dir,port))+"\n",{flag:"wx"});
  console.log(port);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  assert.equal(process.argv.length,3);
  await makeConfig(process.argv[2]);
}

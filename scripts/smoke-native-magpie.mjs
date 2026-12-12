import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { promisify } from "node:util";
import { dirname, isAbsolute, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright";

const sig = Buffer.from([137,80,78,71,13,10,26,10]);
function chunk(name, data) {
  const part = Buffer.concat([Buffer.from(name), data]);
  let crc = ~0;
  for (const byte of part) {
    crc ^= byte;
    for (let i=0;i<8;i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const header = Buffer.alloc(4), footer = Buffer.alloc(4);
  header.writeUInt32BE(data.length); footer.writeUInt32BE((~crc) >>> 0);
  return Buffer.concat([header, part, footer]);
}
function sprite(w,h,two=false) {
  const ihdr=Buffer.alloc(13);
  ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h,4); ihdr[8]=8; ihdr[9]=6;
  const stride=w*4+1, pixels=Buffer.alloc(stride*h);
  for(let y=4;y<h-4;y++) for(let x=0;x<w;x++){
    const half=two?w/2:w, local=x%half;
    if(local<4||local>=half-4) continue;
    const at=y*stride+1+x*4;
    pixels.set([x<half?218:34,71,181,255],at);
  }
  return Buffer.concat([sig, chunk("IHDR",ihdr), chunk("IDAT",deflateSync(pixels)), chunk("IEND",Buffer.alloc(0))]);
}
function reference(value) {
  assert.ok(typeof value==="string" && value.startsWith("data:image/png;base64,"));
  const bytes=Buffer.from(value.slice("data:image/png;base64,".length),"base64");
  assert.ok(bytes.subarray(0,8).equals(sig));
  return { bytes, dimensions:[bytes.readUInt32BE(16),bytes.readUInt32BE(20)] };
}
const three=sprite(36,24), front=sprite(24,28);
const still=sprite(32,32), walk=sprite(64,32);
let requestIndex=0, masterBytes;
const problems=[];
const fixture=createServer(async (req,res)=>{
  try {
    assert.equal(req.method,"POST");
    assert.equal(req.url,"/v1/images/edits");
    assert.equal(req.headers.authorization,"Bearer CiOnlySyntheticValue");
    assert.match(req.headers["content-type"]??"",/^application\/json\b/);
    const chunks=[]; let size=0;
    for await(const part of req){
      size+=part.length;
      if(size>4*1024*1024) throw Error("Fixture request too large");
      chunks.push(part);
    }
    const body=JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.model,"gflow/nano3");
    assert.equal(body.n,1);
    assert.equal(body.response_format,"b64_json");
    assert.equal(Object.hasOwn(body,"output_format"),false);
    assert.equal(typeof body.prompt,"string");
    assert.ok(Array.isArray(body.image));
    let image=still;
    if(requestIndex===0){
      assert.equal(body.image.length,2);
      const [[firstW,firstH],[secondW,secondH]]=body.image.map(ref=>reference(ref).dimensions);
      // Rust may downscale or upscale the fixture when normalizing; orientation/aspect identifies each upload.
      assert.ok(Math.abs(firstW/firstH-36/24)<0.02);
      assert.ok(Math.abs(secondW/secondH-24/28)<0.02);
      assert.match(body.prompt,/three-view reference/);
    }else{
      assert.ok(requestIndex<5,"Unexpected extra generation, retry, or reopen request");
      assert.equal(body.image.length,1);
      const ref=reference(body.image[0]);
      assert.deepEqual(ref.dimensions,[512,512]);
      assert.match(body.prompt,[/standing idle pose/,/two equal columns/,/petted on the head/,/held up, paws dangling/][requestIndex-1]);
      if(requestIndex===1) masterBytes=ref.bytes;
      else assert.ok(masterBytes.equals(ref.bytes),"An action did not reuse the locked parent asset");
      if(requestIndex===2) image=walk;
    }
    requestIndex++;
    res.writeHead(200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({data:[{b64_json:image.toString("base64")}]}));
  }catch{
    problems.push("Unexpected synthetic gateway request shape");
    if(!res.headersSent) res.writeHead(422);
    res.end("{}");
  }
});

async function until(fn, timeout=25000) {
  const end=Date.now()+timeout;
  do { const result=await fn(); if(result) return result; await sleep(200); } while(Date.now()<end);
  throw Error("Timed out waiting for the requested native-smoke condition");
}
async function stop(owned, page) {
  if(!owned||owned.exitCode!==null) return;
  await page?.locator("#close").click({timeout:1500}).catch(()=>{});
  if(owned.exitCode===null && owned.pid) {
    await until(()=>owned.exitCode!==null || owned.signalCode!==null,3000).catch(async()=>{
      owned.kill(); await until(()=>owned.exitCode!==null || owned.signalCode!==null,3000);
    });
  }
}
const runPowerShell = promisify(execFile);

// Use Microsoft's documented explicit WebView2 debug port. Chromium's
// DevToolsActivePort file layout is not a supported WebView2 contract.
async function reserveLoopbackPort() {
  const reservation = createTcpServer();
  await new Promise((ok, fail) => {
    reservation.once("error", fail);
    reservation.listen(0, "127.0.0.1", ok);
  });
  const port = reservation.address().port;
  await new Promise((ok, fail) => reservation.close(error => error ? fail(error) : ok()));
  return port;
}

async function probeOwnedDebugger(port, pid) {
  assert.ok(Number.isInteger(port) && port > 1023 && port <= 65535);
  assert.ok(Number.isInteger(pid) && pid > 0);
  // Restrict inspection to this one locally reserved listener. Reject wildcard
  // binding and processes outside the installed app's child process tree.
  const source = [
    "$ErrorActionPreference='Stop'",
    "$owners=@(Get-NetTCPConnection -State Listen -LocalPort " + port + " -ErrorAction SilentlyContinue)",
    "$app=Get-Process -Id " + pid + " -ErrorAction SilentlyContinue",
    "$window=if ($app -and $app.MainWindowHandle -ne 0) { 'window' } else { 'no-window' }",
    "if (!$owners.Count) {",
    "  $children=@(Get-CimInstance Win32_Process -Filter ('ParentProcessId=' + " + pid + ") | Where-Object Name -eq 'msedgewebview2.exe')",
    "  $flagged=@($children | Where-Object { $_.CommandLine -match ('--remote-debugging-port=' + " + port + " + '([^0-9]|$)') }).Count",
    "  'absent/' + $window + '/webview=' + $children.Count + '/flags=' + $flagged; exit",
    "}",
    "if (@($owners | Where-Object { $_.LocalAddress -notin @('127.0.0.1','::1') }).Count) { 'wildcard'; exit }",
    "$owner=@($owners | Where-Object LocalAddress -eq '127.0.0.1' | Select-Object -ExpandProperty OwningProcess -Unique)",
    "if ($owner.Count -ne 1) { 'not-loopback-v4'; exit }",
    "$hint=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $owner[0])",
    "if ($hint.Name -ine 'msedgewebview2.exe') { 'unexpected-process'; exit }",
    "$parentId=[int]$hint.ParentProcessId",
    "for($d=0;$d -lt 12 -and $parentId -gt 0;$d++) {",
    "  if ($parentId -eq " + pid + ") { 'owned'; exit }",
    "  $entry=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $parentId)",
    "  if (!$entry -or $entry.ParentProcessId -eq $parentId) { break }",
    "  $parentId=[int]$entry.ParentProcessId",
    "}",
    "'unowned'"
  ].join("\n");
  try {
    const { stdout } = await runPowerShell("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", source],
      { timeout: 5000, windowsHide: true });
    const kind = stdout.trim();
    return ["wildcard","not-loopback-v4","unexpected-process","owned","unowned"].includes(kind) ||
      /^absent\/(?:window|no-window)\/webview=\d+\/flags=\d+$/.test(kind) ? kind : "ownership-probe-error";
  } catch { return "ownership-probe-error"; }
}

function expectedAppPage(page) {
  try {
    const url = new URL(page.url());
    return !url.username && !url.password && !url.port &&
      ((url.protocol === "tauri:" && url.hostname === "localhost") ||
       (["http:", "https:"].includes(url.protocol) && url.hostname === "tauri.localhost"));
  } catch { return false; }
}

async function start(binary,profile) {
  const port = await reserveLoopbackPort();
  const origin="http://127.0.0.1:"+port;
  const env = {
    ...process.env, WEBVIEW2_USER_DATA_FOLDER:profile,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-address=127.0.0.1 --remote-debugging-port="+port+
      " --disable-background-networking --disable-component-update"
  };
  delete env.WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER;
  const proc=spawn(binary,[],{cwd:dirname(binary),stdio:"ignore", windowsHide:false, env});
  let error;
  proc.on("error", err=>{error=err;});
  let stage="owned WebView2 loopback listener", lastProbe="not-checked";
  try {
    await until(async()=>{
      if(error||proc.exitCode!==null) throw Error("Installed app did not remain open");
      if(!proc.pid) return false;
      lastProbe=await probeOwnedDebugger(port,proc.pid);
      if(["wildcard","unexpected-process","unowned","not-loopback-v4"].includes(lastProbe)) {
        throw Error("Rejected unexpected or non-local debugger listener");
      }
      return lastProbe==="owned";
    },35000);
    stage="CDP connection";
    const browser=await chromium.connectOverCDP(origin,{timeout:10000});
    try{
      stage="Tauri page target";
      const ctx=await until(()=>browser.contexts()[0]);
      const page=await until(()=>ctx.pages().find(expectedAppPage));
      page.setDefaultTimeout(15000);
      return {proc,browser,page,ctx};
    }catch(error){await browser.close().catch(()=>{});throw error;}
  }catch(error){
    const alive=!!proc.pid && !proc.killed && proc.exitCode===null && proc.signalCode===null;
    console.error("Native target discovery: stage="+stage+"; listener="+lastProbe+"; appAlive="+alive);
    await stop(proc);
    throw error;
  }
}

function status(page,id,value) {
  return page.waitForFunction(([id,value])=>
    document.getElementById(id)?.textContent?.includes(value),[id,value],{timeout:15000});
}
const guard = process.platform==="win32" && process.env.GITHUB_ACTIONS==="true" &&
  process.env.RUNNER_ENVIRONMENT==="github-hosted" && process.env.RUNNER_TEMP;
if(guard && process.argv.length===3){
  const temp=await realpath(process.env.RUNNER_TEMP), binary=await realpath(process.argv[2]);
  const rel=relative(temp,binary);
  assert.match(rel,/^pet-install-smoke-[0-9a-f]{32}\\install\\ai-desktop-pet\.exe$/i);
  assert.ok(!isAbsolute(rel));
  const root=await mkdtemp(join(temp,"pet-native-flow-"));
  await new Promise((ok,fail)=>{ fixture.once("error",fail); fixture.listen(0,"127.0.0.1",ok); });
  let app;
  try {
    app=await start(binary,join(root,"webview-fresh"));
    const {page}=app;
    assert.equal(await page.evaluate(()=> "__TAURI_INTERNALS__" in window),true);
    await page.locator("#open-wizard").click();
    // Fresh GitHub-hosted runner should not have a prior package. No app data is written or removed by the harness itself.
    await page.locator("#wizard-load-package").click();
    await status(page,"wizard-save-status","还没有本地保存的宠物");
    await page.locator("#profile-root input").fill("http://127.0.0.1:"+fixture.address().port+"/v1");
    await page.locator("#profile-key input").fill("CiOnlySyntheticValue");
    await page.locator("#profile-consent").click();
    await page.locator("#profile-apply").click();
    await status(page,"profile-status","已应用");
    assert.equal(requestIndex,0,"Applying native profile must not call gateway");
    const png=(name,buffer)=>({name,mimeType:"image/png",buffer});
    await page.locator("#ref-threeView").setInputFiles(png("three.png",three));
    await page.locator("#preview-threeView").waitFor();
    assert.equal(await page.locator("#master-generate").evaluate(el=>el.disabled),true);
    await page.locator("#ref-front").setInputFiles(png("front.png",front));
    await page.locator("#master-generate").click();
    await page.locator("#master-preview").waitFor();
    assert.ok((await page.locator("#master-preview").getAttribute("src")).startsWith("blob:"));
    assert.equal(await page.getByRole("button",{name:"待机：生成动作",exact:true}).evaluate(el=>el.disabled),true);
    await page.locator("#master-accept").click();
    assert.ok(await page.locator("#wizard-publish").evaluate(el=>el.disabled));
    for (const [i,label] of ["待机","走路","摸头","拖起"].entries()){
      await page.getByRole("button",{name:label+"：生成动作",exact:true}).click();
      await page.getByRole("button",{name:label+"：确认",exact:true}).click();
      assert.equal(requestIndex,i+2);
    }
    const before=await page.locator("#stage").evaluate(el=>el.toDataURL());
    await page.locator("#wizard-publish").click();
    await status(page,"scene-label","已保存宠物");
    await page.waitForFunction(before=>document.querySelector("#stage").toDataURL()!==before,before,{timeout:15000});
    await stop(app.proc,app.page);
    await app.browser.close().catch(()=>{});
    app=undefined;
    fixture.closeAllConnections();
    await new Promise(resolve=>fixture.close(resolve)); // No gateway at all for second app process.
    app=await start(binary,join(root,"webview-reopened"));
    await status(app.page,"scene-label","已保存宠物");
    await app.page.waitForFunction(()=>{
      const el=document.querySelector("#stage");
      return el.getContext("2d").getImageData(0,0,el.width,el.height).data.some((v,i,a)=>i%4===0&&v===218&&a[i+1]===71&&a[i+2]===181&&a[i+3]===255);
    },undefined,{timeout:15000});
    assert.equal(requestIndex,5);
    assert.deepEqual(problems,[]);
    console.log("Installed WebView2 + Rust: synthetic loopback MAGPIE references, locked master, four transparent actions, save, offline restart, management-canvas render. No real MAGPIE, signed update, or Win32 follow claim.");
  } finally {
    if(app){await stop(app.proc,app.page);await app.browser.close().catch(()=>{});}
    fixture.closeAllConnections();
    if(fixture.listening) await new Promise(resolve=>fixture.close(resolve));
    await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:250}).catch(()=>{});
  }
}else{
  throw Error("This native harness only accepts a GitHub-hosted Windows NSIS preview executable.");
}

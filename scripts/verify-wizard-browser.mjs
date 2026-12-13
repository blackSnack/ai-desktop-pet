import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { chromium } from "playwright";
import { createServer } from "vite";

// UI-only Chromium check: no Tauri IPC and synthetic pictures only.
const app = await createServer({ server: { host: "127.0.0.1", port: 0, hmr: false, watch: {ignored:["**/.local/**","**/src-tauri/target/**"]} } });
let browser;
try {
  await app.listen();
  const base = app.resolvedUrls.local[0];
  const baseOrigin = new URL(base).origin;
  browser = await chromium.launch(process.env.PET_UI_BROWSER === "msedge" ? {channel:"msedge"} : {});
  const page = await browser.newPage({ viewport: { width: 440, height: 344 }, serviceWorkers: "block" });
  page.setDefaultTimeout(12000);
  const external = [];
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (['http:', 'https:'].includes(url.protocol) && url.origin !== baseOrigin) {
      external.push(url.origin); return route.abort();
    }
    return route.continue();
  });
  await page.goto(base,{waitUntil:"domcontentloaded"});
  await page.evaluate(() => Promise.all(['wa-dialog','wa-button','wa-input','wa-select','wa-callout'].map(x => customElements.whenDefined(x))));
  const launch = page.getByRole("button", { name: "创建主宠", exact: true });
  const field = page.locator("#ref-threeView");
  const model = page.locator("#profile-model-choice");
  const master = page.locator("#master-generate");
  const publish = page.locator("#wizard-publish");
  const button = name => page.getByRole("button", {name, exact:true});

  assert.equal(await page.locator("#create-panel").isVisible(), true);
  assert.equal(await page.locator("#settings-panel").isVisible(), false);
  assert.equal(await model.inputValue(),"");
  assert.ok(await model.isDisabled());
  assert.equal(await page.locator("#profile-model").isVisible(),false);
  assert.ok(await page.locator("#profile-apply").evaluate(el=>el.disabled));
  const consent = page.getByRole("checkbox", { name: "了解生成会上传所选图片，且可能计费", exact: true });
  assert.equal(await consent.isChecked(),false);
  await consent.focus();
  await page.keyboard.press("Space");
  assert.equal(await consent.isChecked(),true);
  await page.keyboard.press("Space");
  assert.equal(await consent.isChecked(),false);
  await page.setViewportSize({width:1120,height:760});
  const options = await page.locator(".workflow-card").first().boundingBox();
  const preview = await page.locator(".preview-card").boundingBox();
  assert.ok(options && preview && preview.x > options.x + options.width);
  for (const [width,height] of [[896,608],[747,507],[400,320]]) {
    await page.setViewportSize({width,height});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth));
    const next=page.locator("#workflow-next");
    await next.scrollIntoViewIfNeeded();
    assert.ok(await next.isVisible());
  }
  await page.setViewportSize({width:1120,height:760});
  await launch.focus();
  await page.keyboard.press("Enter");
  await page.locator('[data-workflow-step="refs"]').focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(()=>document.activeElement?.id==="step-refs");
  assert.ok(await master.evaluate(el=>el.disabled));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGMwUZD5j4wZSBcAAPlaFvGMEx9IAAAAAElFTkSuQmCC", "base64");
  await field.setInputFiles({ name: "three.png", mimeType: "image/png", buffer: png });
  await page.waitForFunction(() => !document.getElementById("preview-threeView").hidden);
  assert.ok(await master.evaluate(el=>el.disabled));
  await field.setInputFiles([]);
  assert.ok(!(await page.locator("#preview-threeView").evaluate(el=>el.hidden)));
  await page.locator("#ref-front").setInputFiles({ name: "front.png", mimeType: "image/png", buffer: png });
  await page.locator('[data-workflow-step="master"]').click();
  await page.waitForFunction(() => !document.getElementById("master-generate").disabled);
  assert.equal(await page.locator("#master-prompt").isVisible(),false);
  await master.click();
  await page.getByText("待确认",{exact:true}).waitFor();
  await button("确认母版").click();
  assert.ok(await publish.evaluate(el=>el.disabled));
  for (const label of ["待机","走路","摸头","拖起"]) {
    await button(label+"：加载演示").click();
    await button(label+"：确认").click();
  }
  assert.ok(!(await publish.evaluate(el=>el.disabled)));
  await page.locator('[data-workflow-step="launch"]').click();
  await publish.click();
  await page.waitForFunction(() => !document.getElementById("pet-panel").hidden && document.activeElement?.id === "pet-title");
  // The merged unsigned/browser updater remains visibly disabled; no network or native IPC.
  await page.locator('[data-panel="settings-panel"]').click();
  assert.equal(await page.locator("#create-panel").isVisible(), false);
  const openUpdates = button("更新");
  await openUpdates.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.getElementById("updates-panel").open);
  assert.ok(await page.locator("#updates-check").isDisabled());
  assert.equal(await page.locator("#updates-install").isVisible(), false);
  assert.match(await page.locator("#updates-status").textContent(), /未启用签名自动更新/);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.getElementById("updates-panel").open && document.activeElement?.id === "open-updates");
  assert.deepEqual(pageErrors,[]);
  assert.deepEqual(external,[]);
  console.log("Chromium UI: approval layout, 100/125/150% equivalent viewport and narrow overflow checks; keyboard workflow entry; references, master and four actions; preview and isolated updater; no external network.");
} finally {
  await browser?.close();
  await app.close();
}

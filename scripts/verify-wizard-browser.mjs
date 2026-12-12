import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { chromium } from "playwright";
import { createServer } from "vite";

// UI-only Chromium check: no Tauri IPC and synthetic pictures only.
const app = await createServer({ server: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  await app.listen();
  const base = app.resolvedUrls.local[0];
  const baseOrigin = new URL(base).origin;
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 440, height: 344 }, serviceWorkers: "block" });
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
  await page.goto(base);
  await page.evaluate(() => Promise.all(['wa-dialog','wa-button','wa-input','wa-select','wa-callout'].map(x => customElements.whenDefined(x))));
  const launch = page.getByRole("button", { name: "创角", exact: true });
  const dialog = page.locator("#wizard");
  const field = page.locator("#ref-threeView");
  const model = page.locator("#profile-model-choice");
  const master = page.locator("#master-generate");
  const publish = page.locator("#wizard-publish");
  const button = name => page.getByRole("button", {name, exact:true});

  await launch.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.getElementById("wizard").open && document.activeElement?.id === "ref-threeView");
  // A native modal makes background DOM inert but Chromium can still pass
  // through browser chrome at a traversal boundary (activeElement is body).
  // Reject any focus on background page controls and require real traversal
  // inside the modal rather than pinning focus on the initial input.
  for (const key of ["Tab", "Shift+Tab"]) {
    const visited = new Set();
    for (let i = 0; i < 24; i++) {
      await page.keyboard.press(key);
      const focus = await dialog.evaluate(el => {
        const active = document.activeElement;
        return {
          modal: el.shadowRoot.querySelector("dialog").matches(":modal"),
          inside: active === el || el.contains(active),
          boundary: active === document.body || active === null,
          name: active?.id || active?.localName
        };
      });
      assert.ok(focus.modal);
      assert.ok(focus.inside || focus.boundary, `${key} step ${i + 1} escaped to ${focus.name}`);
      if (focus.inside) visited.add(focus.name);
    }
    assert.ok(visited.size >= 3, `${key} did not traverse dialog controls: ${[...visited]}`);
  }
  await page.evaluate(() => document.getElementById("follow").focus());
  assert.equal(await page.evaluate(() => document.activeElement?.id === "follow"), false);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.getElementById("wizard").open && document.activeElement?.id === "open-wizard");
  await launch.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "ref-threeView");
  assert.equal(await model.evaluate(el => el.value),"suggested");
  assert.ok(await page.locator("#profile-apply").evaluate(el=>el.disabled));
  assert.ok(await master.evaluate(el=>el.disabled));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGMwUZD5j4wZSBcAAPlaFvGMEx9IAAAAAElFTkSuQmCC", "base64");
  await field.setInputFiles({ name: "three.png", mimeType: "image/png", buffer: png });
  await page.waitForFunction(() => !document.getElementById("preview-threeView").hidden);
  assert.ok(await master.evaluate(el=>el.disabled));
  await field.setInputFiles([]);
  assert.ok(!(await page.locator("#preview-threeView").evaluate(el=>el.hidden)));
  await page.locator("#ref-front").setInputFiles({ name: "front.png", mimeType: "image/png", buffer: png });
  await page.waitForFunction(() => !document.getElementById("master-generate").disabled);
  assert.equal(await page.locator("#master-prompt").isVisible(),false);
  await button("加载母版演示").click();
  await page.getByText("待确认",{exact:true}).waitFor();
  await button("确认母版").click();
  assert.ok(await publish.evaluate(el=>el.disabled));
  for (const label of ["待机","走路","摸头","拖起"]) {
    await button(label+"：加载演示").click();
    await button(label+"：确认").click();
  }
  assert.ok(!(await publish.evaluate(el=>el.disabled)));
  await button("装到窗口试播").click();
  await page.waitForFunction(() => !document.getElementById("wizard").open && document.activeElement?.id === "open-wizard");
  // The merged unsigned/browser updater remains visibly disabled; no network or native IPC.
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
  console.log("Chromium UI: keyboard entry/trap/Escape/restore; local reference slots, optional prompts, master and four action approvals; preview; disabled unsigned updater; no external network.");
} finally {
  await browser?.close();
  await app.close();
}

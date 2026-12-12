import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, appendFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const [root, binary] = process.argv.slice(2);
const read = name => readFileSync(join(root, name));
const profile = join(process.env.APPDATA, 'io.github.blacksnack.pet-update-ci');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function snapshot() {
  const dir = join(profile, 'action-packages-v1', 'installed-update-fixture-v1');
  const files = readdirSync(dir).sort();
  assert.equal(files.length, 7);
  return hash(JSON.stringify(files.map(file => [file, hash(readFileSync(join(dir, file)))])));
}
function report(message) {
  console.log(message);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n\n');
}

const installer = read('next.exe');
const signatures = { bad: read('wrong.sig').toString().trim(), good: read('next.exe.sig').toString().trim() };
assert.notEqual(signatures.bad, signatures.good);
const origin = 'https://127.0.0.1:38443';
const path = '/blackSnack/ai-desktop-pet/releases/download/v0.1.2/ai-desktop-pet-windows-x64-setup.exe';
let scenario = 'current';
const requests = [];
const server = createServer({ key: read('tls.key'), cert: read('tls.pem') }, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/latest.json') {
    requests.push(scenario + ':check');
    if (scenario === 'current') return res.writeHead(204).end();
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      version: '0.1.2', notes: 'Local signed update',
      platforms: { 'windows-x86_64': { url: origin + path, signature: signatures[scenario] } }
    }));
  }
  if (req.url !== path) return res.writeHead(404).end();
  res.setHeader('Content-Length', installer.length);
  res.setHeader('Content-Type', 'application/octet-stream');
  const stage = scenario;
  res.on('finish', () => requests.push(stage + ':download'));
  res.end(installer);
});

async function connect() {
  for (let i = 0; i < 90; i++) {
    try {
      const browser = await chromium.connectOverCDP('http://127.0.0.1:39221', { timeout: 1500 });
      const page = browser.contexts()[0]?.pages().find(item => !item.url().startsWith('devtools:'));
      if (page) return page;
      await browser.close();
    } catch { /* WebView2 is starting */ }
    await delay(500);
  }
  throw Error('Installed WebView2 did not appear');
}
async function openUpdates(version) {
  const page = await connect();
  page.setDefaultTimeout(20000);
  await page.locator('#scene-label').filter({ hasText: '已保存宠物' }).waitFor();
  await page.locator('#open-updates').click();
  await page.locator('#installed-app-version').filter({ hasText: version }).waitFor();
  return page;
}
async function check(page, expected) {
  await page.locator('#updates-check').click();
  const status = page.locator('#updates-status');
  try {
    await status.filter({ hasText: expected }).waitFor();
  } finally {
    console.log(scenario, await status.textContent(), requests);
  }
}
function installedPid() {
  const output = execFileSync('pwsh', ['-NoProfile', '-Command',
    "Get-Process ai-desktop-pet | Where-Object Path -eq $env:PET_TEST_BINARY | Select-Object -ExpandProperty Id"],
    {encoding: 'utf8'});
  const pid = Number(output.trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  return pid;
}

server.listen(38443, '127.0.0.1');
await once(server, 'listening');
try {
  const before = snapshot();
  process.env.PET_TEST_BINARY = binary;
  const app = spawn(binary, [], { cwd: join(root, 'installed'), stdio: 'ignore' });
  app.unref();
  const page = await openUpdates('0.1.1');
  assert.equal(installedPid(), app.pid);
  const install = page.locator('#updates-install');
  await check(page, '当前已是最新版本');
  assert.ok(await install.isHidden());
  assert.deepEqual(requests, ['current:check']);
  report('Installed 0.1.1: HTTPS 204, current status, no installer request.');

  scenario = 'bad';
  await check(page, '发现 0.1.2');
  await install.click();
  await page.locator('#updates-status').filter({hasText: '下载、验证或启动安装失败'}).waitFor();
  assert.equal(installedPid(), app.pid);
  assert.equal(snapshot(), before);
  assert.ok(await install.isHidden());
  assert.deepEqual(requests.slice(1), ['bad:check', 'bad:download']);
  report('Wrong disposable signer: complete download, UI rejected installation, original PID and role intact. Installer SHA256 ' + hash(installer));

  scenario = 'good';
  await check(page, '发现 0.1.2');
  await page.locator('#updates-notes').filter({hasText: 'Local signed update'}).waitFor();
  const closed = page.waitForEvent('close', { timeout: 120000 });
  await install.click({noWaitAfter: true});
  await closed;
  await delay(2000);
  const restarted = await openUpdates('0.1.2');
  const pid = installedPid();
  assert.notEqual(pid, app.pid);
  assert.equal(snapshot(), before);
  assert.deepEqual(requests.slice(3), ['good:check', 'good:download']);
  report('Same NSIS bytes, valid signature: automatic restart 0.1.1 PID ' + app.pid +
    ' -> 0.1.2 PID ' + pid + '. Saved pet loaded twice. Role SHA256 ' + before);
  await restarted.context().browser().close();
} finally {
  server.close();
  server.closeAllConnections();
}

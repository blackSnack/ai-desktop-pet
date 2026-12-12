import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, appendFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const runPowerShell = promisify(execFile);
const cdpPort = 39221;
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

// Verify the listener opened by the CI-only Tauri config before connecting.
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

async function connect(pid) {
  const end = Date.now() + 45000;
  let outcome = 'not-checked';
  do {
    outcome = await probeOwnedDebugger(cdpPort, pid);
    if (['wildcard', 'not-loopback-v4', 'unexpected-process', 'unowned'].includes(outcome)) {
      throw Error('Rejected unexpected debugger listener: ' + outcome);
    }
    if (outcome === 'owned') {
      const browser = await chromium.connectOverCDP('http://127.0.0.1:' + cdpPort, { timeout: 5000 }).catch(() => undefined);
      const page = browser?.contexts()[0]?.pages().find(expectedAppPage);
      if (page) return page;
    }
    await delay(500);
  } while (Date.now() < end);
  throw Error('Installed app did not expose a reviewed WebView2 listener: ' + outcome);
}
async function openUpdates(version, pid) {
  const page = await connect(pid);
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
    "$ErrorActionPreference='Stop'; @(Get-Process -Name ai-desktop-pet -ErrorAction SilentlyContinue | Where-Object Path -eq $env:PET_TEST_BINARY) | Select-Object -ExpandProperty Id; exit 0"],
    {encoding: 'utf8', timeout: 5000, windowsHide: true}).trim();
  if (!output) return 0; // Expected after launcher exits, before NSIS relaunch.
  assert.match(output, /^[1-9][0-9]*$/, 'Expected exactly one installed app process');
  return Number(output);
}

server.listen(38443, '127.0.0.1');
await once(server, 'listening');
try {
  const before = snapshot();
  process.env.PET_TEST_BINARY = binary;
  const app = spawn(binary, [], { cwd: join(root, 'installed'), stdio: 'ignore', windowsHide: false });
  let launchError;
  app.once('error', error => { launchError = error; });
  app.unref();
  await once(app, 'spawn');
  assert.ifError(launchError);
  const page = await openUpdates('0.1.1', app.pid);
  assert.equal(installedPid(), app.pid);
  const install = page.locator('#updates-install');
  await check(page, '当前已是最新版本');
  assert.ok(await install.isHidden());
  assert.ok(requests.length > 0 && requests.every(value => value === 'current:check'));
  const beforeWrong = requests.length;
  report('Installed 0.1.1: HTTPS 204, current status, no installer request.');

  scenario = 'bad';
  await check(page, '发现 0.1.2');
  await install.click();
  await page.locator('#updates-status').filter({hasText: '下载、验证或启动安装失败'}).waitFor();
  assert.equal(installedPid(), app.pid);
  assert.equal(snapshot(), before);
  assert.ok(await install.isHidden());
  assert.deepEqual(requests.slice(beforeWrong), ['bad:check', 'bad:download']);
  report('Wrong disposable signer: complete download, UI rejected installation, original PID and role intact. Installer SHA256 ' + hash(installer));

  const beforeGood = requests.length;
  scenario = 'good';
  await check(page, '发现 0.1.2');
  await page.locator('#updates-notes').filter({hasText: 'Local signed update'}).waitFor();
  const closed = page.waitForEvent('close', { timeout: 120000 });
  await install.click({noWaitAfter: true});
  await closed;
  assert.deepEqual(requests.slice(beforeGood).filter(value => value !== 'current:check'), ['good:check', 'good:download']);
  report('Correct signer: exact NSIS bytes downloaded, old WebView2 closed; awaiting installer relaunch.');
  scenario = 'current';
  let pid = 0;
  let observedGap = false;
  const restartDeadline = Date.now() + 45000;
  do {
    pid = installedPid();
    if (pid === 0 && !observedGap) {
      observedGap = true;
      console.log('Installer restart gap: no app at the installed path yet');
    }
    if (pid > 0 && pid !== app.pid) break;
    await delay(500);
  } while (Date.now() < restartDeadline);
  assert.ok(pid > 0 && pid !== app.pid, 'Installer did not relaunch the upgraded process at the original installed path within 45 seconds; the harness does not start it');
  const restarted = await openUpdates('0.1.2', pid);
  assert.equal(snapshot(), before);
  assert.deepEqual(requests.slice(beforeGood).filter(value => value !== 'current:check'), ['good:check', 'good:download']);
  report('Same NSIS bytes, valid signature: automatic restart 0.1.1 PID ' + app.pid +
    ' -> 0.1.2 PID ' + pid + '. Saved pet loaded twice. Role SHA256 ' + before);
  await restarted.context().browser().close();
} finally {
  server.close();
  server.closeAllConnections();
}

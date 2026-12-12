import { readFile, readdir, mkdir, writeFile, copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const [evidence, nsisCopying, pluginArchive] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.ok((process.env.GITHUB_EVENT_NAME === 'pull_request' && /^refs\/pull\/[1-9][0-9]*\/merge$/.test(process.env.GITHUB_REF ?? '')) ||
  (process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main'));

const target = 'src-tauri/release-notices';
const utf8 = new TextDecoder('utf-8', { fatal: true });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = async f => utf8.decode(await readFile(f));
const parse = async f => JSON.parse(await read(f));
const lock = await parse('package-lock.json');
const renderer = await parse(join(evidence, 'vite-production-modules.json'));
assert.deepEqual(renderer.unmapped, []);
assert.deepEqual(renderer.virtualModules, ['vite'], 'Unreviewed virtual renderer code');
const classes = Object.keys(renderer.packageModules);
assert.equal(classes.length, 10, 'Renderer class count changed: audit before packaging');
for (const key of classes) assert.ok(
  ['@awesome.me/webawesome','@floating-ui/core','@floating-ui/dom','@floating-ui/utils',
  '@lit/reactive-element','@shoelace-style/localize','@tauri-apps/api','composed-offset-position',
  'lit-element','lit-html'].some(name => key === 'node_modules/'+name), 'Unreviewed renderer code: '+key);
let frontend = 'Renderer code: production module map and Vite-generated preload helper.\n';
await mkdir(target);
for (const key of [...classes, 'node_modules/vite']) {
  const pkg = await parse(join(key, 'package.json'));
  const entry = lock.packages[key];
  assert.ok(entry?.integrity?.startsWith('sha512-') && pkg.version === entry.version);
  const files = (await readdir(key, { withFileTypes: true }))
    .filter(x => x.isFile() && /^(?:licen[cs]e|copying|notice|copyright)(?:[._ -].*)?$/i.test(x.name));
  assert.ok(files.length, 'Missing notice: '+pkg.name);
  for (const { name } of files) {
    const bytes = await readFile(join(key, name));
    assert.ok(bytes.length > 10 && bytes.length < 256*1024);
    frontend += '\n'+pkg.name+' '+pkg.version+' | '+name+' | SHA256 '+sha(bytes)+'\n\n'+utf8.decode(bytes)+'\n';
  }
}
await writeFile(join(target, 'frontend.txt'), frontend);
await copyFile(join(evidence, 'cargo-candidate-notices.txt'), join(target, 'rust.txt'));
const cargoGraph = await parse(join(process.env.RUNNER_TEMP, 'cargo-windows-resolve.json'));
const rings = cargoGraph.packages.filter(x => x.name === 'ring' && x.version === '0.17.14' &&
  x.source === 'registry+https://github.com/rust-lang/crates.io-index');
assert.equal(rings.length, 1, 'Expected one pinned ring crate');
const ring = dirname(rings[0].manifest_path);
for (const name of ['LICENSE','LICENSE-BoringSSL','LICENSE-other-bits']) {
  await copyFile(join(ring, name), join(target, 'ring-'+name+'.txt'));
}
await copyFile(nsisCopying, join(target, 'nsis-copying.txt'));
const pluginHash = '83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96';
assert.equal(sha(await readFile(pluginArchive)), pluginHash);
const pluginDir = join(process.env.RUNNER_TEMP, 'notice-nsis-plugin-legal');
const pluginNotices = (await readdir(pluginDir, { withFileTypes: true }))
  .filter(x => x.isFile() && /^[A-Za-z0-9._-]+\.txt$/.test(x.name)).map(x => x.name).sort();
assert.ok(pluginNotices.length >= 7 && pluginNotices.includes('provenance.txt'));
await writeFile(join(target, 'nsis-plugin.txt'),
  (await Promise.all(pluginNotices.map(async name => '==== '+name+' ====\n'+await read(join(pluginDir,name))))).join('\n\n'));


const rawLock = (await read('src-tauri/Cargo.lock')).replaceAll('\r\n', '\n');
const inventory = await parse(join(evidence, 'dependency-inventory.json'));
const mpl = inventory.cargo.filter(x => x.license?.includes('MPL-2.0') && x.scope === 'runtime-candidate');
assert.deepEqual(mpl.map(x => x.name), ['cssparser','dtoa-short','option-ext','selectors']);
let source = 'MPL 2.0 source availability\nhttps://www.mozilla.org/en-US/MPL/2.0/\n\n';
for (const { name, version } of mpl) {
  const block = rawLock.split('[[package]]').filter(
    x => x.includes('\nname = "'+name+'"\n') && x.includes('\nversion = "'+version+'"\n'));
  assert.equal(block.length, 1);
  const checksum = block[0].match(/\nchecksum = "([0-9a-f]{64})"/)?.[1];
  assert.ok(checksum && block[0].includes('registry+https://github.com/rust-lang/crates.io-index'));
  source += name+' '+version+' exact unmodified registry source:\nhttps://static.crates.io/crates/'+name+'/'+name+'-'+version+'.crate\nSHA256 '+checksum+'\n';
}
await writeFile(join(target, 'mpl-source.txt'), source);
await writeFile(join(target, 'README.txt'), 'AI Desktop Pet Windows: third-party notices.\n'
  +'See frontend.txt, rust.txt, ring-LICENSE*.txt, nsis-copying.txt, nsis-plugin.txt and mpl-source.txt in this directory.\n'
  +'NSIS 3.13 uses zlib in this test. Installer plugin nsis_tauri_utils v0.6.1 binary is pinned (ZIP SHA256 '
  +pluginHash+'); exact publisher dependency evidence and primary notices appear in nsis-plugin.txt. \n'
  +'Windows WebView2 is acquired via Tauri default download bootstrapper, not a local fixed runtime payload.\n');

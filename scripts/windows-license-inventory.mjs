import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const packagePath = /^(?:node_modules\/(?:@[-.\w]+\/)?[-.\w]+\/)*node_modules\/(?:@[-.\w]+\/)?[-.\w]+$/;
const licenseName = /^(?:licen[cs]e|copying|notice|copyright|unlicense)(?:[._ -].*)?$/i;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function candidatePackages(lock) {
  if (lock.lockfileVersion !== 3 || !lock.packages?.['']) throw new Error('npm lock schema changed');
  return Object.entries(lock.packages).filter(([key, val]) =>
    key && !val.dev && (!val.os || val.os.includes('win32') || (!val.os.some(x => !x.startsWith('!')) && !val.os.includes('!win32'))) &&
    (!val.cpu || val.cpu.includes('x64') || (!val.cpu.some(x => !x.startsWith('!')) && !val.cpu.includes('!x64'))))
    .sort(([a],[b]) => compare(a,b)).map(([key,val]) => {
      if (!packagePath.test(key) || key.split('/').some(x=>x === '.' || x === '..') || !val.version ||
          val.link || !/^https:\/\/registry\.npmjs\.org\//.test(val.resolved ?? '') || !/^sha512-[A-Za-z0-9+/=]+$/.test(val.integrity ?? '')) {
        throw new Error('Unreviewed lock entry: ' + key);
      }
      return [key,val];
    });
}

async function frontend(root, lock) {
  const unknown = [];
  const textBlocks = [];
  const entries = [];
  const rootModules = await realpath(join(root, 'node_modules'));
  for (const [key, val] of candidatePackages(lock)) {
    const dir = await realpath(join(root, key));
    const rel = relative(rootModules, dir);
    if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new Error('Package leaves installed modules: ' + key);
    const [, name] = key.match(/node_modules\/((?:@[-.\w]+\/)?[-.\w]+)$/);
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    if (pkg.name !== name || pkg.version !== val.version) throw new Error('Installed package mismatch: ' + key);
    const license = pkg.license ?? val.license ?? null;
    if (typeof license !== 'string' || (val.license && pkg.license && val.license !== pkg.license)) {
      unknown.push({package:key, reason:'missing or disagreeing license declarations'});
    }
    const names = (await readdir(dir, {withFileTypes:true}))
      .filter(x => x.isFile() && licenseName.test(x.name)).map(x => x.name).sort(compare);
    const texts = [];
    for (const f of names) {
      const file = join(dir, f), st = await lstat(file);
      if (!st.isFile() || st.isSymbolicLink() || st.size < 1 || st.size > 256 * 1024) {
        unknown.push({package:key, reason:'nonregular/oversize notice: '+f});
        continue;
      }
      const bytes = await readFile(file);
      const body = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
      if (!body.trim() || body.includes('\0')) {
        unknown.push({package:key, reason:'invalid notice: '+f});
        continue;
      }
      texts.push({file:f, sha256:sha256(bytes)});
      textBlocks.push('== '+name+' '+val.version+' | '+f+' ==\n\n'+body.trimEnd());
    }
    if (!texts.length) unknown.push({package:key, reason:'no shipped LICENSE/COPYING/NOTICE file at package root; inspect exact upstream version'});
    entries.push({name, version:val.version, path:key, integrity:val.integrity, license, texts});
  }
  return { entries, unknown, textBlocks };
}

export function cargoCandidates(data) {
  if (!data.resolve?.root || !Array.isArray(data.packages) || !Array.isArray(data.resolve.nodes)) {
    throw new Error('Cargo metadata lacks the resolved root and graph');
  }
  // This inventory is conservative: include build/proc-macro dependencies, but
  // dev-only edges do not participate. It is not a report of machine-code linkage.
  const nodes = new Map(data.resolve.nodes.map(x=>[x.id,x]));
  const packages = new Map(data.packages.map(x=>[x.id,x]));
  const walk = includeBuild => {
    const queue = [data.resolve.root];
    const visited = new Set();
    for (let cursor = 0; cursor < queue.length; ++cursor) {
      const id = queue[cursor];
      if (visited.has(id)) continue;
      const node = nodes.get(id);
      const pkg = packages.get(id);
      if (!node || !pkg) throw new Error('Missing Cargo graph entry');
      if (!includeBuild && pkg.targets?.some(t => t.kind.includes('proc-macro'))) continue;
      visited.add(id);
      for (const dep of node.deps) {
        if (dep.dep_kinds.some(k => k.kind === null || (includeBuild && k.kind === 'build'))) queue.push(dep.pkg);
      }
    }
    return visited;
  };
  const runtime = walk(false), visited = walk(true);
  return [...visited].map(id=>{
    const p = packages.get(id);
    if (p.source !== null && p.source !== 'registry+https://github.com/rust-lang/crates.io-index') {
      throw new Error('Unexpected nonregistry Rust package: '+p.name);
    }
    return { name:p.name, version:p.version, source:p.source === null ? 'local' : 'crates.io',
      license:p.license ?? null, declaresLicenseFile:!!p.license_file, nativeLinkName:p.links ?? null,
      scope:runtime.has(id) ? 'runtime-candidate' : 'build-or-proc-macro-candidate' };
  }).sort((a,b)=>compare(a.name+' '+a.version,b.name+' '+b.version));
}

async function main() {
  const [output, metadata] = process.argv.slice(2);
  if (!output || !metadata || process.argv.length !== 4) {
    throw new Error('usage: node scripts/windows-license-inventory.mjs NEW_OUTPUT_DIR CARGO_METADATA_FILE');
  }
  const lockContent = await readFile('package-lock.json');
  const cargoLock = await readFile('src-tauri/Cargo.lock');
  const npm = await frontend(process.cwd(), JSON.parse(lockContent));
  const graph = cargoCandidates(JSON.parse(await readFile(metadata,'utf8')));
  await mkdir(output,{recursive:false});
  const inventory = { scope:'x86_64-pc-windows-msvc; conservative dependencies, not proof of compiled payload',
    npmLockSha256:sha256(lockContent),cargoLockSha256:sha256(cargoLock),
    frontend:npm.entries, unresolvedFrontend:npm.unknown, cargo:graph };
  await writeFile(join(output,'dependency-inventory.json'), JSON.stringify(inventory,null,2)+'\n');
  await writeFile(join(output,'npm-candidate-notices.txt'),
    'Conservative npm inventory. Not a complete Windows installer notice.\n\n'+npm.textBlocks.join('\n\n')+'\n');
  for (const p of graph.filter(x=>x.license?.includes('MPL-2.0'))) {
    console.log('MPL candidate: '+p.name+' '+p.version+' ('+p.scope+')');
  }
  console.log('npm candidate packages: '+npm.entries.length+'; unresolved: '+npm.unknown.length+
    '; Windows Cargo candidates: '+graph.length+'. Manual packaging review still required.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();

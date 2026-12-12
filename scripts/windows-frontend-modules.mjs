import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { build } from 'vite';

const [path] = process.argv.slice(2);
assert.ok(path && isAbsolute(path), 'Specify an absolute temporary output path');
const outputs = new Map(), unresolved = new Set(), virtual = new Set(), assets = new Set();
const packagePath = /(?:^|\/)(node_modules\/(?:@[-.\w]+\/)?[-.\w]+)(?:\/|$)/;
function visit(raw, output) {
  const id = raw.replaceAll('\\', '/');
  if (id.startsWith('\0')) {
    if (!id.includes('/')) virtual.add(id.slice(1));
    else if (!id.includes('/node_modules/')) {
      const prefix = id.match(/^\0(@?[-:.\w]+)(?:[/?]|$)/)?.[1];
      virtual.add(prefix ?? '(unresolved virtual module)');
    }
  }
  const i = id.lastIndexOf('/node_modules/');
  const tail = i >= 0 ? id.slice(i+1) : id;
  const match = tail.match(packagePath);
  if (!match) {
    if (id.includes('/node_modules/')) unresolved.add('unmapped node_modules path');
    return;
  }
  // Recover lock path for roots as well as npm's nested dependency installations.
  const norm = id.replace(/^\0/,'');
  const first = norm.indexOf('node_modules/');
  const last = norm.lastIndexOf('node_modules/');
  const lockkey = norm.slice(first,last) + match[1];
  if (!/^(?:node_modules\/(?:@[-.\w]+\/)?[-.\w]+\/)*node_modules\/(?:@[-.\w]+\/)?[-.\w]+$/.test(lockkey)) {
    unresolved.add(match[1]);
    return;
  }
  const seen = outputs.get(lockkey) ?? new Set();
  seen.add(output);
  outputs.set(lockkey,seen);
}
let ran = false;
await build({
  build: {write:false, emptyOutDir:false},
  plugins: [{
    name:'windows-notice-evidence',
    apply:'build',
    generateBundle(_options, bundle) {
      ran = true;
      for (const [file,item] of Object.entries(bundle)) {
        if (item.type === 'chunk') {
          for (const id of Object.keys(item.modules)) visit(id,file);
        } else {
          assets.add(file);
          for (const id of (item.originalFileNames ?? [])) visit(id,file);
        }
      }
    },
  }],
});
assert.ok(ran && outputs.size, 'Build emitted no renderer evidence');
await writeFile(path, JSON.stringify({
  packageModules:Object.fromEntries([...outputs.entries()].sort().map(([k,v])=>[k,[...v].sort()])),
  virtualModules:[...virtual].sort(), emittedAssets:[...assets].sort(), unmapped:[...unresolved].sort(),
  scope:'Vite production output evidence; copied public assets and build-generated code require review',
},null,2)+'\n');
console.log('Renderer emitted module classes: '+outputs.size+'; virtual classes: '+virtual.size+'; unmapped paths: '+unresolved.size);

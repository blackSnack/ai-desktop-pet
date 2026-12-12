import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { changelog, checkSignatureKey, checkSignatureVersion, feed, matchSignedProvenance, overlay, updateManifest, versionFor } from './windows-release.mjs';

const b64 = (s) => Buffer.from(s).toString('base64');
const dummyPubkey = b64('untrusted comment: minisign public key: fixture\nAAAA\n');
const fixtureSignature = (v) => b64('untrusted comment: signature from tauri secret key\nAAAA\ntrusted comment: timestamp:0\tfile:setup.exe'+ (v ? '\tversion:'+v : '')+'\nAAAA\n');

test('run number yields deterministic bounded NSIS SemVer', () => {
  assert.equal(versionFor('17'), '0.1.17');
  assert.equal(versionFor('65535'), '0.1.65535');
  for (const n of [undefined, '0', '01', '-1', '123456', '65536', '1\n', '1;2']) assert.throws(() => versionFor(n));
});

test('preview never arms updater; release requires verifying key and bound version', () => {
  const preview = overlay('preview');
  assert.equal(preview.plugins, undefined);
  assert.equal(preview.bundle.createUpdaterArtifacts,false);
  assert.throws(() => overlay('signed','0.1.17',b64('untrusted comment: minisign secret key\nAAAA\n')));
  const signed = overlay('signed','0.1.17',dummyPubkey);
  assert.equal(signed.version,'0.1.17');
  assert.deepEqual(signed.plugins.updater.endpoints,[feed]);
  assert.equal(signed.plugins.updater.requireSignedVersion,true);
});

test('wrong, missing, and duplicate signed versions cannot enter manifest', () => {
  assert.throws(() => checkSignatureVersion(fixtureSignature('0.1.2'),'0.1.3'));
  assert.throws(() => checkSignatureVersion(fixtureSignature(),'0.1.3'));
  assert.throws(() => checkSignatureVersion(fixtureSignature('0.1.3\tversion:0.1.3'),'0.1.3'));
  const ready = updateManifest('0.1.3',fixtureSignature('0.1.3'),'修正拖动','2026-12-12T10:00:00Z');
  assert.equal(ready.platforms['windows-x86_64'].url,
    'https://github.com/blackSnack/ai-desktop-pet/releases/download/v0.1.3/ai-desktop-pet-windows-x64-setup.exe');
  assert.equal(ready.notes,'修正拖动');
});

test('changelog is a safe report and rejects unvalidated commit IDs', () => {
  const msg = changelog('0.1.3','1'.repeat(40),[{sha:'1'.repeat(7),subject:'更新 <img> [x](bad) @everyone\n下一行'}]);
  assert.match(msg, /本次合并/);
  assert.doesNotMatch(msg, /<img>/);
  assert.doesNotMatch(msg, /\n下一行/);
  assert.throws(() => changelog('0.1.3','wrong',[]));
  assert.throws(() => changelog('0.1.3','1'.repeat(40),[{sha:'-x',subject:'yo'}]));
});

test('release staging rejects a signing key different from the installed public key', () => {
  const part = (n,k) => {const b=Buffer.alloc(n); b.fill(k,2,10); return b.toString('base64');};
  const pub = b64('untrusted comment: minisign public key\n'+part(42,1));
  const sig = (k) => b64('untrusted comment: signature\n'+part(74,k)+'\ntrusted comment: version:0.1.3\nAAAA');
  assert.doesNotThrow(() => checkSignatureKey(sig(1),pub));
  assert.throws(() => checkSignatureKey(sig(2),pub),/differs/);
});

test('publish checks source run, archive, installer and signature identities', () => {
  const identity = {
    schema: 1, repo: 'blackSnack/ai-desktop-pet', sha: 'a'.repeat(40),
    version: '0.1.3', runId: '4', runNumber: '3', runAttempt: '2',
    publicKeySha256: '1'.repeat(64), handoffArtifactId: '200', handoffArchiveSha256: '2'.repeat(64)
  };
  const signature = fixtureSignature(identity.version), digest = '3'.repeat(64);
  const proof = {...identity, mode: 'signed', digest, signatureSha256: createHash('sha256').update(signature).digest('hex')};
  assert.doesNotThrow(() => matchSignedProvenance(proof, identity, digest, signature));
  for (const [field, wrong] of Object.entries({
    runId: '5', runAttempt: '1', version: '0.1.2', sha: 'b'.repeat(40),
    handoffArtifactId: '201', handoffArchiveSha256: '4'.repeat(64), publicKeySha256: '4'.repeat(64),
    digest: '5'.repeat(64), signatureSha256: '6'.repeat(64), mode: 'release-candidate', extra: true
  })) assert.throws(() => matchSignedProvenance({...proof, [field]: wrong}, identity, digest, signature));
});


// GitHub's Windows checkout can materialize CRLF even when Git stores LF.
const normalizeWorkflow = (source) => source.replace(/\r\n/g, '\n');
const workflow = normalizeWorkflow(readFileSync(new URL('../.github/workflows/windows-release.yml', import.meta.url), 'utf8'));
const packageChecks = readFileSync(new URL('./test-windows-package.ps1', import.meta.url), 'utf8');
function job(name, source = workflow) {
  const match = source.match(new RegExp('^  ' + name + ':\\n([\\s\\S]*?)(?=^  [a-z_]+:\\n|(?![\\s\\S]))', 'm'));
  assert.ok(match, 'missing job ' + name);
  return match[1];
}

test('PR and main picks exactly one NSIS package job and preserves the named PR check', () => {
  const preview = job('preview');
  const release = job('release_build');
  assert.match(preview, /name: Windows x64 preview \(unsigned\)/);
  assert.match(workflow, /permissions:\n  contents: read/);
  const gate = release.match(/^    if: (.+)$/m)[1];
  assert.ok(preview.includes('if: ' + '$' + '{{ !(' + gate + ') }}'));
  const keys = new Map([
    ['github.repository', 'repo'], ['github.event_name', 'event'], ['github.ref', 'ref'],
    ['github.event.repository.private', 'private'], ['vars.WINDOWS_RELEASE_ENABLED', 'enabled']
  ]);
  assert.equal(gate.split(' && ').length, keys.size);
  const gates = gate.split(' && ').map(term => {
    const [, field, value] = /^([.\w]+) == ('[^']*'|false)$/.exec(term) ?? [];
    assert.ok(keys.has(field));
    return [keys.get(field), value === 'false' ? false : value.slice(1, -1)];
  });
  assert.equal(new Set(gates.map(([field]) => field)).size, keys.size);
  const canonicalMain = {repo:'blackSnack/ai-desktop-pet', event:'push', ref:'refs/heads/main', private:false, enabled:'true'};
  for (const [changes, expectSigned] of [
    [{}, true], [{enabled:'false'}, false], [{enabled:''}, false],
    [{event:'pull_request', ref:'refs/pull/42/merge'}, false],
    [{event:'pull_request'}, false], [{repo:'someone/ai-desktop-pet'}, false],
    [{private:true}, false], [{ref:'refs/heads/topic'}, false],
  ]) {
    const ctx = {...canonicalMain, ...changes};
    const signed = gates.every(([field, value]) => ctx[field] === value);
    assert.deepEqual([!signed, signed], [!expectSigned, expectSigned]);
  }
});

test('both package paths use the same tests and verify installed notices, only verified release bytes are handed off', () => {
  const preview = job('preview');
  const release = job('release_build');
  for (const steps of [preview, release]) {
    assert.equal((steps.match(/npm run tauri -- build --ci --bundles nsis/g) ?? []).length, 1);
    assert.equal((steps.match(/\.\/scripts\/test-windows-package\.ps1/g) ?? []).length, 1);
    assert.ok(steps.indexOf('test-windows-package.ps1') < steps.indexOf('prepare-windows-release-notices.ps1'));
    assert.match(steps, /smoke-windows-preview\.ps1.*-VerifyBundledNotices/);
    assert.doesNotMatch(steps, /secrets\.|environment:|contents: write/);
  }
  assert.match(packageChecks, /npm run lint[\s\S]+npm test[\s\S]+npm run test:ui[\s\S]+cargo test --locked/);
  assert.match(release, /stage release \$handoff[\s\S]+smoke-windows-preview\.ps1 -ArtifactDirectory \$handoff -VerifyBundledNotices -ReleaseCandidate[\s\S]+Get-FileHash \(Join-Path \$handoff 'ai-desktop-pet-windows-x64-setup\.exe'\)[\s\S]+steps\.smoke\.outcome == 'success'/);
  assert.match(job('sign'), /needs: release_build/);
});


test('checkout line ending conversion does not change Windows job boundaries', () => {
  const checkout = normalizeWorkflow(workflow.replace(/\n/g, '\r\n'));
  for (const name of ['preview', 'native_wizard_harness', 'release_build', 'sign', 'publish']) {
    assert.equal(job(name, checkout), job(name));
  }
});

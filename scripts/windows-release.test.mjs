import assert from 'node:assert/strict';
import test from 'node:test';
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

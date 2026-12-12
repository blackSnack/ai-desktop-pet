import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyUpdateDigest } from './check-updater-signature.mjs';

export const repo = 'blackSnack/ai-desktop-pet';
export const feed = 'https://github.com/'+repo+'/releases/latest/download/latest.json';
const template = /^0\.1\.[1-9]\d{0,4}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const installerName = 'ai-desktop-pet-windows-x64-setup.exe';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const checked = (ok, message) => { if (!ok) throw new Error(message); };

export function versionFor(raw) {
  checked(/^[1-9]\d{0,4}$/.test(raw ?? '') && Number(raw) <= 65535, 'Invalid Windows patch/build number.');
  return '0.1.'+raw;
}

const decode = (encoded) => {
  checked(typeof encoded === 'string' && encoded.length < 65536 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded), 'Expected a Base64 minisign file.');
  const bytes = Buffer.from(encoded, 'base64');
  checked(bytes.toString('base64') === encoded, 'Noncanonical minisign data.');
  return bytes.toString('utf8');
};

export function overlay(mode, version, pubkey) {
  checked(mode === 'preview' || mode === 'signed', 'Unknown build mode.');
  if (mode === 'signed') {
    checked(template.test(version), 'Expected a Windows release version.');
    checked(/^untrusted comment: minisign public key[^\r\n]*\r?\n[A-Za-z0-9+/=]+\r?\n?$/i.test(decode(pubkey)), 'Invalid updater public key file.');
  }
  return {
    ...(mode === 'signed' && { version, plugins: { updater: {
      pubkey, endpoints: [feed], requireSignedVersion: true, windows: { installMode: 'passive' }
    } } }),
    bundle: { active: true, targets: ['nsis'], createUpdaterArtifacts: false }
  };
}

export const windowsNoticeNames = Object.freeze([
  'README.txt', 'frontend.txt', 'mpl-source.txt', 'nsis-copying.txt', 'nsis-plugin.txt',
  'ring-LICENSE-BoringSSL.txt', 'ring-LICENSE-other-bits.txt', 'ring-LICENSE.txt', 'rust.txt',
]);

async function reviewedWindowsBundle(config) {
  const root = path.join('src-tauri','release-notices');
  const actual = await fs.readdir(root);
  checked(actual.sort().join('\n') === [...windowsNoticeNames].sort().join('\n'), 'Review the exact generated notice set.');
  const resources = {};
  for (const name of windowsNoticeNames) {
    const file = await fs.lstat(path.join(root,name));
    checked(file.isFile() && !file.isSymbolicLink() && file.size > 0 && file.size <= 8 * 1024 * 1024, 'Invalid notice resource.');
    resources['release-notices/'+name] = 'notices/'+name;
  }
  return {...config, bundle: {...config.bundle, resources, windows:{nsis:{compression:'zlib'}}}};
}

export function checkSignatureVersion(signature, version) {
  const lines = decode(signature).trimEnd().split(/\r?\n/);
  const fields = lines[2]?.startsWith('trusted comment: ') ? lines[2].slice(17).split('\t') : [];
  const versions = fields.filter(x => x.startsWith('version:'));
  checked(lines.length === 4 && lines[0].startsWith('untrusted comment: ') &&
    versions.length === 1 && versions[0] === 'version:'+version,
    'Signing did not produce the required version-bound updater signature.');
  return signature;
}

export function checkSignatureKey(signature, pubkey) {
  // Minisign public keys and signatures hold the 8-byte key ID immediately
  // after their 2-byte algorithm identifier. Catch configuration mismatch;
  // the updater still performs full cryptographic verification at runtime.
  const key = Buffer.from(decode(pubkey).trimEnd().split(/\r?\n/)[1] ?? '', 'base64');
  const sig = Buffer.from(decode(signature).trimEnd().split(/\r?\n/)[1] ?? '', 'base64');
  checked(key.length === 42 && sig.length === 74 &&
    key.subarray(2, 10).equals(sig.subarray(2, 10)), 'Updater signature key differs from the configured verifying key.');
}

function safeSubject(line) {
  return line.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/@/g, '＠').replace(/[\\<>\[\]\x60*_~|]/g, '\\$&').trim().slice(0, 250);
}

export function changelog(version, sha, commitRows) {
  checked(template.test(version) && shaPattern.test(sha), 'Invalid release identity.');
  return [
    'Windows x64 · '+version, '', '源代码提交：'+sha, '',
    '### 本次合并', '',
    ...commitRows.map(({ sha: short, subject }) => {
      checked(/^[0-9a-f]{7,40}$/.test(short), 'Invalid changelog SHA.');
      return '- '+(safeSubject(subject) || '无标题')+' ('+short+')';
    }),
    '', '此安装包包含 Tauri 自动更新签名；它不等同于 Windows Authenticode 签名。'
  ].join('\n')+'\n';
}

export function updateManifest(version, signature, notes, date) {
  checked(template.test(version) && Number.isFinite(Date.parse(date)), 'Invalid update metadata.');
  return {version, notes, pub_date: date, platforms: {'windows-x86_64': {
    signature: checkSignatureVersion(signature, version),
    url: 'https://github.com/'+repo+'/releases/download/v'+version+'/'+installerName
  }}};
}

const shell = (bin, ...args) => execFileSync(bin, args, {encoding:'utf8', stdio:['ignore','pipe','pipe']}).trim();
const git = (...args) => shell('git', ...args);
const gh = (...args) => shell('gh', ...args);
function ghOptional(...args) {
  const r = spawnSync('gh', args, {encoding:'utf8'});
  if (r.error) throw r.error;
  if (r.status === 0) return JSON.parse(r.stdout);
  if (/\b(?:HTTP 404|release not found)\b/i.test(r.stderr)) return null;
  throw new Error('GitHub API response was not a definitive success or not-found.');
}

const writeJson = (file, obj) => fs.writeFile(file, JSON.stringify(obj, null, 2)+'\n');
const envSha = () => {
  const sha = process.env.GITHUB_SHA;
  checked(shaPattern.test(sha ?? ''), 'Invalid GitHub source SHA.');
  return sha;
};

function exactEventIdentity() {
  const sha = envSha();
  checked(process.env.GITHUB_REPOSITORY === repo && process.env.GITHUB_EVENT_NAME === 'push' &&
    process.env.GITHUB_REF === 'refs/heads/main' && git('rev-parse','HEAD') === sha,
    'Release build and publication require this exact repository main push.');
  const runId = process.env.GITHUB_RUN_ID, runNumber = process.env.GITHUB_RUN_NUMBER, runAttempt = process.env.GITHUB_RUN_ATTEMPT;
  checked([runId, runNumber, runAttempt].every(x => /^[1-9]\d{0,20}$/.test(x ?? '')), 'Invalid GitHub run identity.');
  const key = process.env.TAURI_UPDATER_PUBLIC_KEY?.trim();
  const version = versionFor(runNumber);
  overlay('signed', version, key);
  return {schema:1,repo,sha,version,runId,runNumber,runAttempt,publicKeySha256:hash(key)};
}

export function matchSignedProvenance(actual, expected, digest, signature) {
  checked(actual && typeof actual === 'object' && !Array.isArray(actual) &&
    Object.keys(actual).length === Object.keys(expected).length + 3 &&
    Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && actual[key] === value) &&
    actual.mode === 'signed' && actual.digest === digest && actual.signatureSha256 === hash(signature),
    'Package signer provenance mismatch.');
}

async function stage(mode, directory) {
  checked(mode === 'preview' || mode === 'release', 'Unknown build mode.');
  const sha = envSha();
  checked(git('rev-parse', 'HEAD') === sha, 'Build checkout differs from the event SHA.');
  const out = path.join(process.env.CARGO_TARGET_DIR, 'release', 'bundle', 'nsis');
  const candidates = (await fs.readdir(out)).filter(n => n.endsWith('.exe'));
  checked(candidates.length === 1 && candidates[0].includes('x64'), 'Expected exactly one x64 NSIS installer.');
  await fs.mkdir(directory, {recursive:true});
  const old = path.join(out, candidates[0]);
  const name = mode === 'release' ? installerName : 'ai-desktop-pet-unsigned-preview-windows-x64.exe';
  const installer = path.join(directory, name);
  await fs.copyFile(old, installer);
  const bytes = await fs.readFile(installer);
  const digest = hash(bytes);
  if (mode === 'release') {
    checked(bytes.length <= 160 * 1024 * 1024 && bytes.subarray(0, 2).toString('ascii') === 'MZ', 'Invalid release installer.');
    await writeJson(path.join(directory,'package-provenance.json'), {
      ...exactEventIdentity(), mode:'release-candidate', digest, signatureSha256:null
    });
  } else {
    await writeJson(path.join(directory,'package-provenance.json'), {sha, version:null, mode, digest, signatureSha256:null});
  }
  await fs.writeFile(path.join(directory,'SHA256SUMS.txt'), digest+'  '+name+'\n');
}

async function publish(directory) {
  const identity = exactEventIdentity();
  const {sha, version} = identity;
  const current = () => gh('api','repos/'+repo+'/git/ref/heads/main','--jq','.object.sha');
  const latest = () => ghOptional('api','repos/'+repo+'/releases/latest');
  const tag = 'v'+version;
  const resolveTag = (candidate) => {
    checked(/^v0\.1\.[1-9]\d{0,4}$/.test(candidate), 'Unexpected release tag.');
    const ref = 'refs/tags/'+candidate;
    const refs = git('ls-remote','origin',ref,ref+'^{}').split('\n').filter(Boolean).map(l => l.split('\t'));
    return refs.find(row => row[1] === ref+'^{}')?.[0] ?? refs.find(row => row[1] === ref)?.[0] ?? null;
  };
  if (current() !== sha) {
    console.log('Main advanced; its newer build will own the update feed. Per-commit package retained.');
    return;
  }
  const provenance = JSON.parse(await fs.readFile(path.join(directory,'package-provenance.json'),'utf8'));
  const shaFile = path.join(directory, 'SHA256SUMS.txt');
  const file = path.join(directory,installerName);
  const sigFile = file+'.sig';
  const signature = checkSignatureVersion((await fs.readFile(sigFile,'utf8')).trim(),version);
  const bytes = await fs.readFile(file);
  checked(bytes.length <= 160 * 1024 * 1024 && bytes.subarray(0, 2).toString('ascii') === 'MZ', 'Invalid release installer.');
  const digest = hash(bytes);
  const handoffArtifactId = process.env.EXPECTED_BUILD_ARTIFACT_ID;
  const handoffArchiveSha256 = process.env.EXPECTED_BUILD_ARCHIVE_SHA256;
  checked(/^[1-9]\d{0,20}$/.test(handoffArtifactId ?? '') && /^[0-9a-f]{64}$/.test(handoffArchiveSha256 ?? ''),
    'Missing source build archive identity.');
  matchSignedProvenance(provenance, {...identity, handoffArtifactId, handoffArchiveSha256}, digest, signature);
  checked((await fs.readFile(shaFile,'utf8')).trim() === digest+'  '+installerName, 'Package checksum mismatch.');
  // The actual NSIS bytes and bound version must verify against the channel key
  // before making any public release or updater-manifest write.
  verifyUpdateDigest(createHash('blake2b512').update(bytes).digest(),
    process.env.TAURI_UPDATER_PUBLIC_KEY.trim(), signature, version);
  const assets = ['latest.json', installerName, installerName+'.sig', 'SHA256SUMS.txt', 'package-provenance.json'];
  const ghr = (...args) => gh(...args,'--repo',repo);
  const release = () => ghOptional('release','view',tag,'--repo',repo,'--json','isDraft,targetCommitish,assets');
  const existing = release();
  if (existing && !existing.isDraft) {
    checked(resolveTag(tag) === sha && assets.every(name => existing.assets.some(a=>a.name===name)),
      'Existing release is not the expected complete immutable release.');
    console.log('Exact release already published; no assets replaced.');
    return;
  }
  const tagSha = resolveTag(tag);
  checked(!tagSha || tagSha === sha, 'Release tag points to another commit.');
  const previous = latest();
  let range = sha;
  if (previous) {
    const priorTag = previous.tag_name;
    const priorSha = resolveTag(priorTag);
    checked(shaPattern.test(priorSha ?? '') && Number(priorTag.split('.')[2]) < Number(version.split('.')[2]),
      'A previous release is not in this channel or is not older.');
    git('merge-base','--is-ancestor',priorSha,sha);
    range = priorSha+'..'+sha;
  }
  const rows = git('log','--first-parent','--format=%h%x09%s',range).split('\n').filter(Boolean).map(line => {
    const sep = line.indexOf('\t');
    return {sha:line.slice(0,sep),subject:line.slice(sep+1)};
  });
  const notes = changelog(version,sha,rows);
  const notesPath = path.join(directory,'notes.md');
  await fs.writeFile(notesPath,notes);
  await writeJson(path.join(directory,'latest.json'),updateManifest(version,signature,notes,new Date().toISOString()));
  if (!existing) ghr('release','create',tag,'--draft','--target',sha,'--title','AI Desktop Pet '+version,'--notes-file',notesPath);
  else checked(existing.targetCommitish === sha, 'Existing draft targets another commit.');
  ghr('release','upload',tag,'--clobber',...assets.map(name=>path.join(directory,name)));
  const draft = release();
  checked(draft?.isDraft && assets.every(name => draft.assets.some(a=>a.name===name)), 'Draft asset upload incomplete.');
  if (current() !== sha) {
    console.log('Main advanced during upload; stale draft left unpublished.');
    return;
  }
  ghr('release','edit',tag,'--draft=false','--latest=true','--notes-file',notesPath);
  const promoted = latest();
  checked(promoted?.tag_name === tag && resolveTag(tag) === sha &&
    assets.every(name => promoted.assets.some(a=>a.name===name)), 'Latest release verification failed.');
  console.log('Published signed Windows x64 release '+tag+' at '+sha+'.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [command, mode, output, noticeOption] = process.argv.slice(2);
  if (command === 'version') console.log(versionFor(process.env.GITHUB_RUN_NUMBER));
  else if (command === 'config') {
    const version = mode === 'signed' ? versionFor(process.env.GITHUB_RUN_NUMBER) : null;
    const config = overlay(mode,version,process.env.TAURI_UPDATER_PUBLIC_KEY?.trim());
    checked(!noticeOption || noticeOption === 'bundled-notices', 'Unknown installer notice mode.');
    await writeJson(output,noticeOption ? await reviewedWindowsBundle(config) : config);
  } else if (command === 'stage') await stage(mode, output);
  else if (command === 'publish') await publish(mode);
  else throw new Error('Unknown release command.');
}

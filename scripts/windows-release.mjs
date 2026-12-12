import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

async function stage(mode, directory) {
  checked(mode === 'preview' || mode === 'signed', 'Unknown build mode.');
  const sha = envSha();
  checked(git('rev-parse', 'HEAD') === sha, 'Build checkout differs from the event SHA.');
  const out = path.join(process.env.CARGO_TARGET_DIR, 'release', 'bundle', 'nsis');
  const candidates = (await fs.readdir(out)).filter(n => n.endsWith('.exe'));
  checked(candidates.length === 1 && candidates[0].includes('x64'), 'Expected exactly one x64 NSIS installer.');
  await fs.mkdir(directory, {recursive:true});
  const old = path.join(out, candidates[0]);
  const name = mode === 'signed' ? installerName : 'ai-desktop-pet-unsigned-preview-windows-x64.exe';
  await fs.copyFile(old, path.join(directory, name));
  const version = mode === 'signed' ? versionFor(process.env.GITHUB_RUN_NUMBER) : null;
  const digest = hash(await fs.readFile(old));
  let signatureSha256 = null;
  if (mode === 'signed') {
    const sig = checkSignatureVersion((await fs.readFile(old+'.sig', 'utf8')).trim(), version);
    checkSignatureKey(sig,process.env.TAURI_UPDATER_PUBLIC_KEY?.trim());
    await fs.writeFile(path.join(directory, name+'.sig'), sig+'\n');
    signatureSha256 = hash(sig);
  }
  await fs.writeFile(path.join(directory,'SHA256SUMS.txt'), digest+'  '+name+'\n');
  await writeJson(path.join(directory,'package-provenance.json'), {sha, version, mode, digest, signatureSha256});
}

async function publish(directory) {
  const sha = envSha();
  checked(process.env.GITHUB_REPOSITORY === repo && process.env.GITHUB_EVENT_NAME === 'push' &&
    process.env.GITHUB_REF === 'refs/heads/main' && git('rev-parse','HEAD') === sha, 'Publication is restricted to this repository main push.');
  const current = () => gh('api','repos/'+repo+'/git/ref/heads/main','--jq','.object.sha');
  const latest = () => ghOptional('api','repos/'+repo+'/releases/latest');
  const version = versionFor(process.env.GITHUB_RUN_NUMBER);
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
  const digest = hash(await fs.readFile(file));
  checked(provenance.sha === sha && provenance.mode === 'signed' && provenance.version === version &&
    digest === provenance.digest && hash(signature) === provenance.signatureSha256 &&
    (await fs.readFile(shaFile,'utf8')).trim() === digest+'  '+installerName, 'Package provenance mismatch.');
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
  const [command, mode, output] = process.argv.slice(2);
  if (command === 'version') console.log(versionFor(process.env.GITHUB_RUN_NUMBER));
  else if (command === 'config') {
    const version = mode === 'signed' ? versionFor(process.env.GITHUB_RUN_NUMBER) : null;
    await writeJson(output,overlay(mode,version,process.env.TAURI_UPDATER_PUBLIC_KEY?.trim()));
  } else if (command === 'stage') await stage(mode, output);
  else if (command === 'publish') await publish(mode);
  else throw new Error('Unknown release command.');
}

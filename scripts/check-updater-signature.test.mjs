import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { verifyUpdateDigest } from "./check-updater-signature.mjs";

const encode = data => Buffer.from(data).toString("base64");
const digest = data => createHash("blake2b512").update(data).digest();
function disposableFixture(version, bytes, optionalKey) {
  const { publicKey, privateKey } = optionalKey || generateKeyPairSync("ed25519");
  const id = randomBytes(8);
  const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const publicFile = encode(`untrusted comment: disposable test key\n${encode(Buffer.concat([Buffer.from("Ed"), id, raw]))}\n`);
  const primary = sign(null, digest(bytes), privateKey);
  const comment = `timestamp:1780000000\tfile:fixture${version ? `\tversion:${version}` : ""}`;
  const global = sign(null, Buffer.concat([primary, Buffer.from(comment)]), privateKey);
  const signature = encode(`untrusted comment: disposable test signature\n${encode(Buffer.concat([Buffer.from("ED"), id, primary]))}\ntrusted comment: ${comment}\n${encode(global)}\n`);
  return { publicFile, signature, digest: digest(bytes) };
}

test("two independently signed release versions verify locally", () => {
  const keyPair = generateKeyPairSync("ed25519");
  for (const version of ["0.1.1", "0.1.2"]) {
    const f = disposableFixture(version, `synthetic payload for ${version}`, keyPair);
    assert.equal(verifyUpdateDigest(f.digest, f.publicFile, f.signature, version), true);
  }
});

test("valid artifact cannot be relabeled as another version", () => {
  const f = disposableFixture("0.1.1", "synthetic release A");
  assert.throws(() => verifyUpdateDigest(f.digest, f.publicFile, f.signature, "0.1.2"), /discordant signed version/);
});

test("changed installer and changed trusted comment each fail signature verification", () => {
  const f = disposableFixture("0.1.1", "synthetic release A");
  assert.throws(() => verifyUpdateDigest(digest("different bytes"), f.publicFile, f.signature, "0.1.1"), /installer or trusted comment/);
  const modified = encode(Buffer.from(f.signature, "base64").toString("utf8").replace("version:0.1.1", "version:0.1.2"));
  assert.throws(() => verifyUpdateDigest(f.digest, f.publicFile, modified, "0.1.2"), /installer or trusted comment/);
});

test("missing signed version, wrong public key and invalid metadata fail closed", () => {
  const f = disposableFixture("", "legacy-shaped synthetic fixture");
  const other = disposableFixture("0.1.1", "fixture for unrelated trust root");
  assert.throws(() => verifyUpdateDigest(f.digest, f.publicFile, f.signature, "0.1.1"), /missing or discordant/);
  assert.throws(() => verifyUpdateDigest(f.digest, other.publicFile, f.signature, "0.1.1"), /key identity/);
  assert.throws(() => verifyUpdateDigest(f.digest, f.publicFile, "this is not Base64", "0.1.1"), /signature encoding/);
});

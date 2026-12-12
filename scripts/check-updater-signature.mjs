import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Offline release rehearsal only. Never replace the bundled Tauri verification.
// This intentionally accepts only the version-bound prehashed Ed25519 format
// emitted by the project's pinned Tauri signer, not every Minisign variant.
const ed25519Spki = Buffer.from("302a300506032b6570032100", "hex");

function decodeCanonical(encoded, max) {
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > max ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("signature encoding");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) throw new Error("signature encoding");
  return bytes;
}

function readEnvelope(text, n) {
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(decodeCanonical(text.trim(), 8192));
  const lines = decoded.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  if (lines.length !== n || !lines[0].startsWith("untrusted comment: ")) {
    throw new Error("signature envelope");
  }
  return lines;
}

export function verifyUpdateDigest(digest, encodedPublicKey, encodedSignature, expectedVersion) {
  if (!Buffer.isBuffer(digest) || digest.length !== 64 ||
      !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(expectedVersion)) {
    throw new Error("digest or release version");
  }
  const keyLines = readEnvelope(encodedPublicKey, 2);
  const sigLines = readEnvelope(encodedSignature, 4);
  const key = decodeCanonical(keyLines[1], 96);
  const signature = decodeCanonical(sigLines[1], 160);
  const trustedSignature = decodeCanonical(sigLines[3], 96);
  const prefix = "trusted comment: ";
  if (key.length !== 42 || key.subarray(0, 2).toString("ascii") !== "Ed" ||
      signature.length !== 74 || signature.subarray(0, 2).toString("ascii") !== "ED" ||
      trustedSignature.length !== 64 || !signature.subarray(2, 10).equals(key.subarray(2, 10)) ||
      !sigLines[2].startsWith(prefix)) {
    throw new Error("signature format or key identity");
  }
  const publicKey = createPublicKey({ key: Buffer.concat([ed25519Spki, key.subarray(10)]), type: "spki", format: "der" });
  const primary = signature.subarray(10);
  const comment = sigLines[2].slice(prefix.length);
  if (!verify(null, digest, publicKey, primary) ||
      !verify(null, Buffer.concat([primary, Buffer.from(comment)]), publicKey, trustedSignature)) {
    throw new Error("installer or trusted comment signature");
  }
  const versions = comment.split("\t").filter(field => field.startsWith("version:"));
  if (versions.length !== 1 || versions[0] !== `version:${expectedVersion}`) {
    throw new Error("missing or discordant signed version");
  }
  return true;
}

async function main(args) {
  if (args.length !== 4) {
    throw new Error("usage: node scripts/check-updater-signature.mjs INSTALLER .SIG PUBLIC_KEY VERSION");
  }
  const [installer, signature, key, version] = args;
  const hash = createHash("blake2b512");
  for await (const chunk of createReadStream(installer)) hash.update(chunk);
  verifyUpdateDigest(hash.digest(), await readFile(key, "utf8"), await readFile(signature, "utf8"), version);
  console.log(`Offline signature and signed version verified: ${version}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(() => {
    // Don't print raw paths, signatures, or file contents.
    console.error("Could not verify the offline installer signature and bound version. See docs/WINDOWS-UPDATE-REHEARSAL.md.");
    process.exitCode = 1;
  });
}

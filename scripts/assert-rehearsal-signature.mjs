import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { verifyUpdateDigest } from "./check-updater-signature.mjs";

const [installer, signature, key, version, result] = process.argv.slice(2);
const expectedErrors = {
  "wrong-key": "signature format or key identity",
  replay: "missing or discordant signed version",
};

async function run() {
  if (process.argv.length !== 7 || !(result === "valid" || Object.hasOwn(expectedErrors, result))) {
    throw new Error("invalid verifier test invocation");
  }
  const hash = createHash("blake2b512");
  for await (const chunk of createReadStream(installer)) hash.update(chunk);
  const bytes = hash.digest();
  const pub = await readFile(key, "utf8");
  const sig = await readFile(signature, "utf8");
  if (result === "valid") {
    verifyUpdateDigest(bytes, pub, sig, version);
    return;
  }
  try {
    verifyUpdateDigest(bytes, pub, sig, version);
  } catch (error) {
    if (error?.message === expectedErrors[result]) return;
    throw error;
  }
  throw new Error("negative verification should have failed");
}

run().catch(() => {
  // Do not print file paths or sensitive material, even on unexpected errors.
  console.error("Offline rehearsal assertion did not produce the expected verification outcome.");
  process.exitCode = 1;
});

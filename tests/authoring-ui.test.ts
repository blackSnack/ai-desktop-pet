import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { promptPreview } from "../src/ui/prompt-preview.ts";

test("read-only system prompt previews exactly mirror native source, no secret or editable inputs", () => {
  const native=readFileSync(new URL("../src-tauri/src/native.rs",import.meta.url),"utf8");
  const master=native.match(/const MASTER_PROMPT: &str = ("[^"]+");/)?.[1];
  assert.ok(master); assert.equal(JSON.parse(master),promptPreview.master);
  const matches=[...native.matchAll(/Self::(Idle|Walk|Petted|Lifted) => ("Use this exact confirmed pet[^"]+")/g)];
  assert.deepEqual(Object.fromEntries(matches.map(x=>[x[1].toLowerCase(),JSON.parse(x[2])])),
    {idle:promptPreview.idle,walk:promptPreview.walk,petted:promptPreview.petted,lifted:promptPreview.lifted});
});

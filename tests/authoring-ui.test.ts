import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { connectDialogFocus } from "../src/ui/focus.ts";
import { chosenImageModel, MAGPIE_MODEL, usesCustomModel } from "../src/ui/model-choice.ts";
import { promptPreview } from "../src/ui/prompt-preview.ts";

test("authoring dialog intentionally focuses first field and restores opener after close", () => {
  class Control extends EventTarget { focusCount=0; focus() {this.focusCount++;} }
  class Dialog extends EventTarget {open=false;}
  const trigger=new Control(), first=new Control(), dialog=new Dialog();
  let stopped=0;
  const control=connectDialogFocus({ dialog,trigger,initialTarget:()=>first,onClose:()=>stopped++ });
  trigger.dispatchEvent(new Event("click")); assert.ok(dialog.open); assert.equal(first.focusCount,0);
  dialog.dispatchEvent(new Event("wa-after-show")); assert.equal(first.focusCount,1);
  control.close(); assert.equal(dialog.open,false);
  dialog.dispatchEvent(new Event("wa-after-hide")); assert.equal(trigger.focusCount,1); assert.equal(stopped,1);
  control.disconnect(); trigger.dispatchEvent(new Event("click")); assert.equal(dialog.open,false);
});
test("MAGPIE preset is an editable local suggestion, other protocols never inherit it", () => {
  assert.equal(chosenImageModel("magpie","suggested","ignored"),MAGPIE_MODEL);
  assert.equal(chosenImageModel("magpie","manual"," custom/model "),"custom/model");
  assert.equal(chosenImageModel("gemini","suggested"," "),"");
  assert.equal(usesCustomModel("openai","suggested"),true);
  assert.equal(usesCustomModel("magpie","suggested"),false);
});
test("read-only system prompt previews exactly mirror native source, no secret or editable inputs", () => {
  const native=readFileSync(new URL("../src-tauri/src/native.rs",import.meta.url),"utf8");
  const master=native.match(/const MASTER_PROMPT: &str = ("[^"]+");/)?.[1];
  assert.ok(master); assert.equal(JSON.parse(master),promptPreview.master);
  const matches=[...native.matchAll(/Self::(Idle|Walk|Petted|Lifted) => ("Use this exact confirmed pet[^"]+")/g)];
  assert.deepEqual(Object.fromEntries(matches.map(x=>[x[1].toLowerCase(),JSON.parse(x[2])])),
    {idle:promptPreview.idle,walk:promptPreview.walk,petted:promptPreview.petted,lifted:promptPreview.lifted});
});

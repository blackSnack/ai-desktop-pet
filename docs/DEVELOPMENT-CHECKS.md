# Development checks without an installer

Use one persistent checkout. Run npm ci once with Node 24, and again if the lockfile changes. Keep node_modules and the Cargo target directories. If you set CARGO_TARGET_DIR yourself, keep it stable across edits rather than using a fresh temporary directory. Do not copy a running or installed app's data into the checkout.

| Change | Fast feedback | What it does not prove |
| --- | --- | --- |
| UI layout, input or wizard | npm run dev for Vite hot refresh; npm run verify:ui for type checking and browser interaction | Rust IPC, Explorer tray, real input through the desktop overlay |
| Prompts, wizard state, animation or updater logic | npm run verify:quick | Gateway compatibility or a signed distribution |
| Image requests or model selection | npm run verify:gateway for native adapter tests with synthetic input and loopback; add verify:ui if controls changed | Paid provider outputs, real credentials or real photos |
| Native app, storage or window behavior | npm run tauri -- dev with a disposable user/profile; reuse the build cache. Do not enable the follow overlay on someone else's active desktop. | NSIS installation, signed updates or real desktop input routing |

For the browser check, use a previously installed Playwright Chromium, or set PET_UI_BROWSER=msedge on Windows to use local Edge. Browser checks only load a loopback URL and synthetic assets. The development app must not point at a real gateway for automatic verification.

A release candidate still needs the actual Windows installer, native tray and click-through checks on a disposable desktop, and the signed update checks. Those are release gates, not the inner development loop. Reuse an exact, hash-verified candidate installer for test-only iterations whenever it is available; rebuild if product inputs change. Passing a development check never counts as passing an installation or release gate.

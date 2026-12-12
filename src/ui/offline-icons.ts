import { setIconPath } from "@awesome.me/webawesome/dist/utilities/base-path.js";

// All current controls use shipped system icons. If a future control uses
// the optional default icon set, resolve only a local path, never a CDN.
setIconPath("/local-ui-icons");

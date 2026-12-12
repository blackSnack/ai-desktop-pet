// MIT Web Awesome core. Only the controls mounted by the authoring view.
import "./offline-icons.ts";
import "@awesome.me/webawesome/dist/styles/themes/default.css";
import "@awesome.me/webawesome/dist/translations/zh-cn.js";
import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/callout/callout.js";
import "@awesome.me/webawesome/dist/components/checkbox/checkbox.js";
import "@awesome.me/webawesome/dist/components/dialog/dialog.js";
import "@awesome.me/webawesome/dist/components/input/input.js";
import "@awesome.me/webawesome/dist/components/option/option.js";
import "@awesome.me/webawesome/dist/components/select/select.js";

export type UiButton = HTMLElement & { type: "button" | "submit"; disabled: boolean };
export type UiDialog = HTMLElement & { open: boolean };
export type UiInput = HTMLElement & { value: string; disabled: boolean; required: boolean };
export type UiCheck = HTMLElement & { checked: boolean; disabled: boolean; required: boolean };
export type UiSelect = HTMLElement & { value: string; disabled: boolean };

export interface DialogFocusOptions {
  dialog: EventTarget & { open: boolean };
  trigger: EventTarget & { focus(): void };
  initialTarget: () => { focus(): void } | undefined;
  onClose?: () => void;
}

// Web Awesome owns modal semantics, Escape, Tab confinement and slotted controls.
// This wires the authoring-specific first stop and restores its own opener.
export function connectDialogFocus({ dialog, trigger, initialTarget, onClose }: DialogFocusOptions) {
  function open() { if (!dialog.open) dialog.open = true; }
  function close() { if (dialog.open) dialog.open = false; }
  function shown(event: Event) { if (event.target === dialog) initialTarget()?.focus(); }
  function hidden(event: Event) {
    if (event.target !== dialog) return;
    onClose?.();
    trigger.focus();
  }
  trigger.addEventListener("click", open);
  dialog.addEventListener("wa-after-show", shown);
  dialog.addEventListener("wa-after-hide", hidden);
  return { close, disconnect() {
    trigger.removeEventListener("click", open);
    dialog.removeEventListener("wa-after-show", shown);
    dialog.removeEventListener("wa-after-hide", hidden);
  } };
}

/**
 * JEFA: switches the operator sets on the web server (`RAKAZO_HIDE_MODEL_SETTINGS` and friends),
 * delivered in one meta tag so the client needs no extra request before its first paint.
 */
export function uiFlag(name: string): boolean {
  if (typeof document === "undefined") return false;
  const flags =
    document.querySelector('meta[name="rakazo-ui-flags"]')?.getAttribute("content") ?? "";
  return flags.split(/\s+/).includes(name);
}

/** Members do not see the model or thinking controls; the server default runs every bot. */
export function hideModelSettings(): boolean {
  return uiFlag("hide-model-settings");
}

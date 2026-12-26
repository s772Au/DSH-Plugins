/**
 * Host half of the default reasoning effort bundle.
 *
 * The control lives in Settings → Models and saves the native pi-ai
 * `providers.<route>.reasoning` field through the settings document. The
 * pi-ai adapter, the model catalog, and the model picker all react to that
 * field themselves, so no Host runtime hook is needed here.
 */
export function apply() {}

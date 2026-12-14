/**
 * Keyboard chords forwarded from inside the web pane's native views.
 *
 * A native child webview is a separate first responder: its key events do not
 * reach the main window, so a shortcut pressed while the page has focus would
 * look dead. The page-side runtime (injected as an initialization script)
 * matches the web pane's own chords and reports them through
 * `document.title` behind the `bnote-key:` prefix; the Rust title callback
 * turns that into the `code-preview-key` event, and the main window runs the
 * bound command in the browser region.
 *
 * The binding parser is shared with the command layer by stringifying the
 * same functions the study reader injects, so a rebinding in
 * `~/.bnote/keybindings.json` reaches the page without a second matcher
 * implementation drifting from the real one.
 */

import { bindingsForCommand, eventKeyName, parseBinding } from "@/commands/keys";

/**
 * Commands whose chords must work while the page holds the keyboard. These
 * are the browser's own keys plus the window-shape chords of code mode; the
 * code editor's chords (format, go to definition) are not meant to fire over
 * a web page.
 */
export const WEB_KEY_COMMANDS = [
  "view.toggle-code-pure-mode",
  "code.toggle-web-pane",
  "code.new-web-tab",
  "code.close-web-tab",
  "code.focus-web-address",
  "code.web-tab-1",
  "code.web-tab-2",
  "code.web-tab-3",
  "code.web-tab-4",
  "code.web-tab-5",
  "code.web-tab-6",
  "code.web-tab-7",
  "code.web-tab-8",
] as const;

/** The default (or overridden) bindings of the web pane, de-duplicated, in command order. */
export function webForwardBindings(): string[] {
  const out: string[] = [];
  for (const id of WEB_KEY_COMMANDS) {
    for (const binding of bindingsForCommand(id, "browser")) {
      if (!out.includes(binding)) out.push(binding);
    }
  }
  return out;
}

/**
 * The in-page runtime. Idempotent (a re-evaluation only updates the key list),
 * and it stops the event once matched so the page's own handlers do not also
 * run for an app chord.
 */
function webKeysRuntime(helpers: {
  keys: string[];
  parseBinding: typeof parseBinding;
  eventKeyName: typeof eventKeyName;
}): void {
  const store = window as unknown as {
    __bnoteWebKeys?: { keys: string[]; installed: boolean };
  };
  const state = store.__bnoteWebKeys ?? { keys: [], installed: false };
  store.__bnoteWebKeys = state;
  state.keys = helpers.keys;
  if (state.installed) return;
  state.installed = true;

  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  function matches(event: KeyboardEvent, binding: string): boolean {
    const parsed = helpers.parseBinding(binding);
    const key = parsed.key;
    if (!key) return false;
    const mods = parsed.mods;
    if (mods.includes("Mod") !== (IS_MAC ? event.metaKey : event.ctrlKey)) return false;
    if (mods.includes("Shift") !== event.shiftKey) return false;
    if (mods.includes("Alt") !== event.altKey) return false;
    if (mods.includes("Ctrl") !== (IS_MAC && event.ctrlKey)) return false;
    if (mods.includes("Meta") !== (!IS_MAC && event.metaKey)) return false;
    return helpers.eventKeyName(event) === key;
  }

  let seq = 0;
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.defaultPrevented) return;
      const hit = state.keys.find((binding) => matches(event, binding));
      if (!hit) return;
      seq += 1;
      document.title = `bnote-key:${JSON.stringify({ key: hit, n: seq })}`;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
}

/** The initialization script handed to the webview for one key set. */
export function webKeysScript(keys: string[]): string {
  const helpers = [
    `keys:${JSON.stringify(keys)}`,
    `parseBinding:${parseBinding.toString()}`,
    `eventKeyName:${eventKeyName.toString()}`,
  ].join(",");
  return `(${webKeysRuntime.toString()})({${helpers}});`;
}

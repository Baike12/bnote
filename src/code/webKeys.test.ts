import { afterEach, describe, expect, it } from "vitest";
import { applyOverrides, normalizeOverrides } from "@/commands/keys";
import { webForwardBindings, webKeysScript } from "./webKeys";

afterEach(() => applyOverrides({}));

describe("web pane key forwarding", () => {
  it("forwards the browser chords and nothing else", () => {
    const keys = webForwardBindings();
    // The normal ↔ pure layout switch is a window-shape chord of code mode:
    // it must reach the page so ⌘⌥. works while the web view holds the keys.
    expect(keys).toContain("Mod-Alt-.");
    expect(keys).toContain("Mod-Alt-/");
    expect(keys).toContain("Mod-t");
    expect(keys).toContain("Mod-w");
    expect(keys).toContain("Mod-l");
    expect(keys).toContain("Mod-1");
    expect(keys).toContain("Mod-8");
    // De-duplicated: one binding string appears once.
    expect(new Set(keys).size).toBe(keys.length);
    // The code editor's own chords do not travel into a web page.
    expect(keys).not.toContain("F12");
    expect(keys).not.toContain("Mod-s");
  });

  it("the browser region's copy of the pure-layout chord reaches the page, the code copy does not", () => {
    applyOverrides(
      normalizeOverrides({
        browser: { "view.toggle-code-pure-mode": "Mod-Alt-p" },
        code: { "view.toggle-code-pure-mode": "Mod-Alt-c" },
      }),
    );
    const keys = webForwardBindings();
    expect(keys).toContain("Mod-Alt-p");
    expect(keys).not.toContain("Mod-Alt-c");
    expect(keys).not.toContain("Mod-Alt-.");
  });

  it("a rebinding reaches the page's key list", () => {
    applyOverrides(normalizeOverrides({ browser: { "code.new-web-tab": "Mod-Shift-t" } }));
    const keys = webForwardBindings();
    expect(keys).toContain("Mod-Shift-t");
    expect(keys).not.toContain("Mod-t");
  });

  it("the code region's own copy of a chord does not reach the page", () => {
    // Regions are independent: rebinding ⌘T in the code region (the terminal)
    // must leave the browser's new-tab chord alone.
    applyOverrides(normalizeOverrides({ code: { "code.new-web-tab": "Mod-Shift-y" } }));
    expect(webForwardBindings()).toContain("Mod-t");
    expect(webForwardBindings()).not.toContain("Mod-Shift-y");
  });

  it("the script carries the key list and the shared binding parser", () => {
    const script = webKeysScript(["Mod-t", "Mod-w"]);
    expect(script).toContain('"Mod-t"');
    expect(script).toContain('"Mod-w"');
    // The same parser/time layer functions the study reader injects, as
    // source text: no second matcher implementation.
    expect(script).toContain("parseBinding:");
    expect(script).toContain("eventKeyName:");
    expect(script).toContain("bnote-key:");
    // Idempotent re-evaluation: the install guard lives in the script.
    expect(script).toContain("installed");
  });
});

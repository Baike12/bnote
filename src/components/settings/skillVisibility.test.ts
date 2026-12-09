import { describe, expect, it } from "vitest";
import { skillVisibility } from "./skillVisibility";

/**
 * The settings page explains a skill the switch cannot fully express: a row
 * can be "on" (not in `disabledSkills`) and still be hidden from the model or
 * the `/` menu by frontmatter. These four states are the whole mapping; a
 * mistake here would put a wrong label next to a skill the agent cannot see.
 */

const skill = (userInvocable: boolean, disableModelInvocation: boolean) => ({
  userInvocable,
  disableModelInvocation,
});

describe("skillVisibility", () => {
  it("leaves an unrestricted skill unlabelled", () => {
    expect(skillVisibility(skill(true, false), true)).toBe("auto");
  });

  it("separates the two author gates", () => {
    expect(skillVisibility(skill(true, true), true)).toBe("manual");
    expect(skillVisibility(skill(false, false), true)).toBe("model-only");
  });

  it("collapses both gates into the typed-name path", () => {
    expect(skillVisibility(skill(false, true), true)).toBe("command-only");
  });

  it("drops the model dimension where the mode has no Skill tool", () => {
    // Invest registers no Skill tool: `disable-model-invocation` changes
    // nothing there, and only the `/` menu gate can hide an entry.
    expect(skillVisibility(skill(true, true), false)).toBe("auto");
    expect(skillVisibility(skill(true, false), false)).toBe("auto");
    expect(skillVisibility(skill(false, true), false)).toBe("command-only");
    expect(skillVisibility(skill(false, false), false)).toBe("command-only");
  });
});

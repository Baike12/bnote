import type { SkillInfo } from "@/lib/tauri";

/**
 * How the two frontmatter gates narrow a skill's entry points.
 *
 * `disable-model-invocation` hides the skill from the model's catalog and the
 * `Skill` tool; `user-invocable: false` hides it from the `/` menu. Both are
 * author declarations read from the skill file, so the settings page displays
 * them instead of offering a second, persisted source for the same state.
 */
export type SkillVisibility = "auto" | "manual" | "model-only" | "command-only";

/**
 * The effective visibility of one skill.
 *
 * `modelHasSkillTool` is false for invest, which registers no `Skill` tool:
 * there the model dimension does not exist, and only the `/` menu gate can
 * hide an entry.
 */
export function skillVisibility(
  skill: Pick<SkillInfo, "userInvocable" | "disableModelInvocation">,
  modelHasSkillTool: boolean,
): SkillVisibility {
  if (!modelHasSkillTool) return skill.userInvocable ? "auto" : "command-only";
  if (skill.disableModelInvocation) {
    return skill.userInvocable ? "manual" : "command-only";
  }
  return skill.userInvocable ? "auto" : "model-only";
}

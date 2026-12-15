import { describe, expect, it } from "vitest";
import {
  CODE_RESIZER_COUNT,
  PROJECTS_MIN_WIDTH,
  projectsDividerWidth,
  projectsReservedWidth,
} from "./projectsWidth";
import { minColumnWidth, RESIZER_WIDTH } from "@/study/layoutModel";

const host = 1600;

describe("projectsDividerWidth", () => {
  it("moves the column with the pointer", () => {
    const width = projectsDividerWidth(
      { projectsWidth: 240, hostWidth: host, reservedWidth: 1000 },
      60,
    );
    expect(width).toBe(300);
  });

  it("stops at the column's own floor", () => {
    const width = projectsDividerWidth(
      { projectsWidth: 240, hostWidth: host, reservedWidth: 1000 },
      -500,
    );
    expect(width).toBe(PROJECTS_MIN_WIDTH);
  });

  it("leaves the right-hand columns their minimum", () => {
    const reserved = 1000;
    const width = projectsDividerWidth(
      { projectsWidth: 240, hostWidth: host, reservedWidth: reserved },
      2000,
    );
    const notesFloor = minColumnWidth(host);
    expect(width).toBe(host - reserved - CODE_RESIZER_COUNT * RESIZER_WIDTH - notesFloor);
  });

  it("in pure mode the flexible content column is not reserved", () => {
    // The content takes the remainder there: counting its current width would
    // push the upper bound below the 180px floor and freeze the divider.
    expect(projectsReservedWidth({ agentWidth: 320, contentWidth: 900, pureMode: true })).toBe(320);
    expect(projectsReservedWidth({ agentWidth: 320, contentWidth: 900, pureMode: false })).toBe(
      1220,
    );
    const host = 1400;
    const agent = 320;
    const hi = projectsDividerWidth(
      {
        projectsWidth: 240,
        hostWidth: host,
        reservedWidth: projectsReservedWidth({
          agentWidth: agent,
          contentWidth: 0,
          pureMode: true,
        }),
      },
      10000,
    );
    expect(hi).toBe(host - agent - CODE_RESIZER_COUNT * RESIZER_WIDTH - minColumnWidth(host));
    expect(hi).toBeGreaterThan(PROJECTS_MIN_WIDTH);
  });
});

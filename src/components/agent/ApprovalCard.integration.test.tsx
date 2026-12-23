/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentApprovalCard } from "./ApprovalCard";

const hosts: HTMLDivElement[] = [];

async function mount(
  tool: string,
  onReply: (allow: boolean, feedback?: string, remember?: boolean) => void,
): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(AgentApprovalCard, {
        approval: { sessionId: "s", id: "p", tool, input: { action: "click" } },
        onReply,
      }),
    );
  });
  return host;
}

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
});

describe("agent approval card", () => {
  it("offers a persistent grant only for Computer requests", async () => {
    const reply = vi.fn();
    const host = await mount("Computer", reply);
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>("button"));
    const remember = buttons.find((b) => b.textContent === "始终允许此应用");
    expect(remember).toBeTruthy();
    await act(async () => {
      remember?.click();
    });
    expect(reply).toHaveBeenCalledWith(true, undefined, true);

    const other = await mount("Bash", vi.fn());
    expect(other.textContent).not.toContain("始终允许此应用");
  });
});

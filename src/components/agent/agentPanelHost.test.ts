import { describe, expect, it, vi } from "vitest";
import { notifyPanelHostMoved, onPanelHostMoved } from "./agentPanelHost";

/**
 * The workspace's move signal (see `agentPanelHost`): a panel's scroll owners
 * hear about their own mount moves and nobody else's.
 */
describe("panel host moves", () => {
  it("tells every listener of the moved panel", () => {
    const a = vi.fn();
    const b = vi.fn();
    const stopA = onPanelHostMoved("code|/a", a);
    const stopB = onPanelHostMoved("code|/a", b);

    notifyPanelHostMoved("code|/a");

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    stopA();
    stopB();
  });

  it("leaves the panels of other scopes alone", () => {
    const mine = vi.fn();
    const other = vi.fn();
    const stopMine = onPanelHostMoved("code|/mine", mine);
    const stopOther = onPanelHostMoved("code|/other", other);

    notifyPanelHostMoved("code|/mine");

    expect(mine).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    stopMine();
    stopOther();
  });

  it("stops after the unsubscribe and releases the key", () => {
    const listener = vi.fn();
    const stop = onPanelHostMoved("study|note", listener);
    stop();
    stop();

    notifyPanelHostMoved("study|note");

    expect(listener).not.toHaveBeenCalled();
  });

  it("takes a move with no listener", () => {
    expect(() => notifyPanelHostMoved("code|/nobody")).not.toThrow();
  });
});

import { describe, expect, it } from "vitest";
import {
  notifySessionsChanged,
  onNewSessionRequest,
  onRemoteAttachRequest,
  onSessionRestore,
  onSessionsChanged,
  requestNewSession,
  requestRemoteAttach,
  requestSessionRestore,
  setPendingCodeNewSession,
  setPendingCodeSession,
  setPendingRemoteAttach,
  takePendingCodeNewSession,
  takePendingCodeSession,
  takePendingRemoteAttach,
} from "./sessionRequest";

describe("pending session pick", () => {
  it("lands only in the checkout it was recorded for, once", () => {
    setPendingCodeSession("/p/a", "s1");
    expect(takePendingCodeSession("/p/a")).toBe("s1");
    expect(takePendingCodeSession("/p/a")).toBeNull();
  });

  it("a pick for another checkout is dropped, not carried over", () => {
    setPendingCodeSession("/p/a", "s1");
    expect(takePendingCodeSession("/p/b")).toBeNull();
    expect(takePendingCodeSession("/p/a")).toBeNull();
  });
});

describe("pending new session", () => {
  it("marks exactly the checkout that should start fresh", () => {
    setPendingCodeNewSession("/p/a");
    expect(takePendingCodeNewSession("/p/a")).toBe(true);
    expect(takePendingCodeNewSession("/p/a")).toBe(false);
  });

  it("a marker for another checkout is dropped", () => {
    setPendingCodeNewSession("/p/a");
    expect(takePendingCodeNewSession("/p/b")).toBe(false);
    expect(takePendingCodeNewSession("/p/a")).toBe(false);
  });
});

describe("session record changes", () => {
  it("announces the project whose records changed, and stops when unsubscribed", () => {
    const seen: string[] = [];
    const off = onSessionsChanged((workdir) => seen.push(workdir));
    notifySessionsChanged("/p/a");
    off();
    notifySessionsChanged("/p/b");
    expect(seen).toEqual(["/p/a"]);
  });
});

describe("remote attach requests", () => {
  it("lands once in the checkout it was recorded for", () => {
    setPendingRemoteAttach("/p/a", "t1");
    expect(takePendingRemoteAttach("/p/a")).toBe("t1");
    expect(takePendingRemoteAttach("/p/a")).toBeNull();
  });

  it("a pick for another checkout is dropped", () => {
    setPendingRemoteAttach("/p/a", "t1");
    expect(takePendingRemoteAttach("/p/b")).toBeNull();
    expect(takePendingRemoteAttach("/p/a")).toBeNull();
  });

  it("notifies the mounted panel and stops after unsubscribe", () => {
    const seen: string[] = [];
    const off = onRemoteAttachRequest((id) => seen.push(id));
    requestRemoteAttach("t1");
    off();
    requestRemoteAttach("t2");
    expect(seen).toEqual(["t1"]);
  });
});

describe("restore and new-session requests", () => {
  it("a restore request reaches every subscribed panel and stops after unsubscribe", () => {
    const first: string[] = [];
    const second: string[] = [];
    const offFirst = onSessionRestore((id) => first.push(id));
    const offSecond = onSessionRestore((id) => second.push(id));

    requestSessionRestore("s1");
    offFirst();
    requestSessionRestore("s2");

    expect(second).toEqual(["s1", "s2"]);
    expect(first).toEqual(["s1"]);
    offSecond();
  });

  it("a new-session request reaches the mounted panel and stops after unsubscribe", () => {
    let calls = 0;
    const off = onNewSessionRequest(() => {
      calls += 1;
    });
    requestNewSession();
    off();
    requestNewSession();
    expect(calls).toBe(1);
  });

  it("a listener that unsubscribes while being notified does not stop the next one", () => {
    // The channel iterates a copy: a panel unmounting inside its own callback
    // must not skip a sibling panel that still needs the request.
    const seen: string[] = [];
    const offFirst = onSessionRestore((id) => {
      seen.push(`first:${id}`);
      offFirst();
    });
    const offSecond = onSessionRestore((id) => seen.push(`second:${id}`));

    requestSessionRestore("s1");

    expect(seen).toEqual(["first:s1", "second:s1"]);
    offSecond();
  });
});

// @vitest-environment jsdom

/**
 * An external read is an ordinary read whose loader the owner holds: the value
 * arrives by publication (an RSC payload through `<LaneHydration>`, a router's
 * loader data), and a re-read asks the owner to publish again.
 *
 * `external` is a real loader, so nothing in the read paths branches on it. What
 * it does when it runs is wait: the promise is settled by being replaced, or it
 * rejects on the timeout — and the ask that makes a publication come is the
 * lane's `refresh`, fired by the *read* rather than from inside the loader. The
 * client mutation surface is open on such an entry like on any other; what stays
 * different is retention (reachability — a `WeakRef` tethered by the publication
 * and by every committed reader — instead of `gcTime`), the shell that outlives
 * its value carrying the fact that an owner fills this key, and `prefetch`,
 * which has no loader to run.
 */

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, expectTypeOf, it, vi } from "vitest";
import { REASK_INTERVAL, setExternalRefFactory } from "../core";
import { readOrCreate } from "./test-utils";
import {
  createLane,
  external,
  laneRead,
  LaneExternalTimeoutError,
  LaneHydration,
  LaneOwnershipError,
  LaneProvider,
  useLane,
  useLanePromise,
} from "../index";
import { EXTERNAL_TIMEOUT } from "../external";
import { hydrateMany, publishedBy } from "../hydrate";
import type {
  Lane,
  LaneExternalReadSpec,
  LaneGatedResult,
  LaneHydrationSnapshots,
  LaneKeyOf,
  LaneLoader,
  LaneRead,
  LaneReadSpec,
  LaneResult,
} from "../types";
import {
  deferred,
  resetVitest,
  settlePromiseHandlers,
  subscribe,
  subscribeLane,
} from "./test-utils";

type Mode = "hidden" | "visible";

const roots: Root[] = [];

let fallbackRenders = 0;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }

  document.body.innerHTML = "";
  fallbackRenders = 0;
  setExternalRefFactory(undefined);
  resetVitest();
});

describe("the external wait", () => {
  it("waits instead of loading, and resolves with the publication", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));

    await flushMicrotasks();
    expect(waiting.status).toBe("pending");

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    await flushMicrotasks();

    // The wait *was* the next publication of this key, so it settles with it
    // rather than being abandoned — the only thing a reader suspended on it can
    // be told, since it has no subscription to notify.
    expect(waiting.status).toBe("fulfilled");
    expect(waiting.value).toEqual({ revision: expect.any(Number), data: "published" });

    // And the store's own promise holds the same publication, so a reader that
    // retried and one that kept the old promise agree.
    await expect(
      readOrCreate<string>(lane, ["task", "t1"], external),
    ).resolves.toEqual({ revision: expect.any(Number), data: "published" });

    // The timeout that would have fired is gone with the wait it belonged to.
    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT * 2);
    await flushMicrotasks();

    expect(waiting.status).toBe("fulfilled");
  });

  it("leaves a client-owned read's abort exactly as it was", async () => {
    const lane = createLane();
    let signal: AbortSignal | undefined;
    const loader = vi.fn((context: { signal: AbortSignal }) => {
      signal = context.signal;
      return new Promise<string>(() => {});
    });

    void readOrCreate<string>(lane, ["task", "t1"], loader);
    await flushMicrotasks();

    // The published value reaches whoever was waiting through the store, never
    // through the signal: a client loader sees the plain `AbortError` it has
    // always seen when its read is superseded.
    lane.set(["task", "t1"], "published");

    expect(signal?.aborted).toBe(true);
    expect((signal?.reason as Error | undefined)?.name).toBe("AbortError");
  });

  it("leaves a wait unsettled when it is stopped without a publication", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));

    await flushMicrotasks();

    // A cancel leaves the cache in place and displaces nothing, so there is no
    // later value to hand over: the wait is dropped rather than settled, and its
    // timer goes with it.
    lane.cancel(["task", "t1"]);
    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT * 2);
    await flushMicrotasks();

    expect(waiting.status).toBe("pending");
  });

  it("rejects with a timeout naming the key when nothing publishes it", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));

    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT - 1);
    await flushMicrotasks();
    expect(waiting.status).toBe("pending");

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(waiting.status).toBe("rejected");
    expect(waiting.error).toBeInstanceOf(LaneExternalTimeoutError);
    expect((waiting.error as LaneExternalTimeoutError).keyId).toBe(
      '["task","t1"]',
    );
    expect((waiting.error as Error).message).toContain('["task","t1"]');
  });

  it("names `refresh` in the timeout, since that is what would have asked", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));

    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT);
    await flushMicrotasks();

    const message = (waiting.error as Error).message;

    expect(message).toContain("invalidated or collected");
    expect(message).toContain("refresh");
  });

  it("keeps the rejection until something retries the key", async () => {
    vi.useFakeTimers();
    const refs = controllableRefs();
    setExternalRefFactory(refs.factory);

    const lane = createLane();
    const waiting = readOrCreate<string>(lane, ["task", "t1"], external);
    track(waiting);
    const unsubscribe = subscribe(lane, ["task", "t1"]);

    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT);
    await flushMicrotasks();

    // React's retry of a reader that never committed is a read like any other,
    // so a read must not restart the wait: the failure would never be reported.
    // Nor may it be collected from under them, as an external value can be.
    refs.collect();
    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT);
    expect(readOrCreate<string>(lane, ["task", "t1"], external)).toBe(waiting);

    lane.invalidateAll(["task"], { onlyIf: "rejected" });
    setExternalRefFactory(undefined);
    const retried = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();
    expect(retried.status).toBe("pending");

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "late" }],
    });
    await flushMicrotasks();

    expect(retried.status).toBe("fulfilled");
    expect(retried.value).toEqual({ revision: expect.any(Number), data: "late" });
    unsubscribe();
  });

  it("replaces the rejection with a publication that comes late", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    track(readOrCreate<string>(lane, ["task", "t1"], external));
    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT);
    await flushMicrotasks();

    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "late" }],
    };
    hydrateMany(lane, snapshots);

    // The recovery the docs give for a published key: nothing is broken any
    // more, so it must not throw away what arrived.
    lane.invalidate(["task", "t1"], { onlyIf: "rejected" });
    await expect(
      readOrCreate<string>(lane, ["task", "t1"], external),
    ).resolves.toMatchObject({ data: "late" });
  });
});

describe("the client mutation surface on an external entry", () => {
  it("writes a value the client has, in place", async () => {
    const lane = createLane();

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });

    const written = lane.set(["task", "t1"], "client");

    // A `set` on a published key is an ordinary write: the client had the value
    // (a mutation's own response), so the promise is fulfilled with no
    // microtask in between and every reader converges without a fallback.
    expect(stamps(written).status).toBe("fulfilled");
    await expect(written).resolves.toEqual({
      revision: expect.any(Number),
      data: "client",
    });
    await expect(
      readOrCreate<string>(lane, ["task", "t1"], external),
    ).resolves.toEqual({ revision: expect.any(Number), data: "client" });
  });

  it("notifies readers of a client write through the transition channel", () => {
    const lane = createLane();
    const notified = vi.fn();

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    subscribeLane(lane, ["task", "t1"], { onInvalidate: notified });

    lane.set(["task", "t1"], "client");

    expect(notified).toHaveBeenCalledTimes(1);
    expect(notified.mock.calls[0]?.[1]).toBe("transition");
  });

  it("keeps a written entry external, so retention stays the owner's", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const refs = controllableRefs();
    setExternalRefFactory(refs.factory);

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    lane.set(["task", "t1"], "client");

    // The write sits in the publication's bucket, so the payload's collection
    // takes both — one rule for the value and for what overwrote it. The
    // recovery is the collected publication's: the next read waits and asks.
    refs.collect();

    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();

    expect(waiting.status).toBe("pending");
  });

  it("updates a published value from what it holds", async () => {
    const lane = createLane();

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });

    await expect(
      lane.update<string>(["task", "t1"], (task) => `${task}+edited`),
    ).resolves.toEqual({
      revision: expect.any(Number),
      data: "published+edited",
    });
  });

  it("invalidates a published key: the value goes, the shell does not", async () => {
    vi.useFakeTimers();

    const lane = createLane();

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });

    lane.invalidate(["task", "t1"]);

    // Marking it stale discards the value and asks nothing of the client: the
    // next read is a wait for the owner's answer.
    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();
    expect(waiting.status).toBe("pending");

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "republished" }],
    });
    await flushMicrotasks();

    expect(waiting.value).toEqual({
      revision: expect.any(Number),
      data: "republished",
    });
  });

  it("removes a published key", async () => {
    vi.useFakeTimers();

    const lane = createLane();

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    lane.remove(["task", "t1"]);

    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();

    expect(waiting.status).toBe("pending");
  });

  it("applies the scoped variants across published and client-owned alike", async () => {
    vi.useFakeTimers();

    const lane = createLane();

    lane.set(["task", "t1"], "client");
    hydrateMany(lane, {
      entries: [{ key: ["task", "t2"], data: "published" }],
    });

    const updated = lane.updateAll<string>(["task"], () => "edited");

    expect(updated).toHaveLength(2);
    await expect(Promise.all(updated)).resolves.toEqual([
      { revision: expect.any(Number), data: "edited" },
      { revision: expect.any(Number), data: "edited" },
    ]);

    expect(() => lane.invalidateAll(["task"])).not.toThrow();
    expect(() => lane.removeAll(["task"])).not.toThrow();
    expect(() => lane.startInvalidationTransition(["task"])).not.toThrow();
  });

  it("refuses to prefetch an external read, and says why", () => {
    const lane = createLane();
    // Rejected by `prefetch`'s parameter type as well (see the type
    // expectations below); this is the cast that gets past it.
    const spec = laneRead<string>({ key: ["task", "t1"], loader: external });

    expect(() =>
      lane.prefetch(spec as unknown as LaneReadSpec<string>),
    ).toThrow(LaneOwnershipError);
    // The one refusal left, and it is about running a loader — not about who
    // may write.
    expect(() =>
      lane.prefetch(spec as unknown as LaneReadSpec<string>),
    ).toThrow(/\["task","t1"\][\s\S]*`prefetch`[\s\S]*no loader to run/);
  });

  // Seeding is a claim of ownership, so a key that is seeded and *also* read
  // with a client loader has two owners. The store settles that in the
  // publisher's favour and says nothing: the read runs, and what it produces is
  // held weakly with no `lastFulfilled` behind it, so the mistake surfaces
  // later — at a write that throws, or a value that quietly went missing. The
  // read is where both halves are visible, so the read is where it is reported.
  describe("a client loader on a published key", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("warns in development, naming the key", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const lane = createLane();

      hydrateMany(lane, {
        entries: [{ key: ["seeded", "warns"], data: "published" }],
      });
      await readOrCreate(lane, ["seeded", "warns"], async () => "client");

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('["seeded","warns"]');
      expect(warn.mock.calls[0]?.[0]).toContain("loader: external");
    });

    it("warns once for a key, not on every read of it", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const lane = createLane();
      const loader = async () => "client";

      hydrateMany(lane, {
        entries: [{ key: ["seeded", "once"], data: "published" }],
      });
      // A reader re-reads on every notification and every reveal; one warning
      // per read would bury the console it is trying to reach.
      await readOrCreate(lane, ["seeded", "once"], loader);
      await readOrCreate(lane, ["seeded", "once"], loader);
      await readOrCreate(lane, ["seeded", "once"], loader);

      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("stays quiet for the combinations that are not a mistake", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const lane = createLane();

      hydrateMany(lane, {
        entries: [{ key: ["seeded", "quiet"], data: "published" }],
      });

      // Reading a seeded key the declared way, and reading an *unseeded* key
      // with a client loader. Neither is two owners.
      await readOrCreate(lane, ["seeded", "quiet"], external);
      await readOrCreate(lane, ["client", "quiet"], async () => "client");

      expect(warn).not.toHaveBeenCalled();
    });
  });
});

/**
 * The ask. An external read has no loader of its own to re-run, so what it does
 * about a value it has not got is ask the owner to render again — `refresh`,
 * which the app supplies (`() => router.refresh()`,
 * `() => revalidator.revalidate()`) and Lane calls out of render.
 */
describe("the owner-ask", () => {
  it("asks when a reader needs a value the owner has not supplied", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    lane.invalidate(["task", "t1"]);

    void readOrCreate<string>(lane, ["task", "t1"], external);

    // Not from the read itself: reads run during render, and `router.refresh()`
    // dispatches a React update.
    expect(refresh).not.toHaveBeenCalled();

    await flushMicrotasks();

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("takes the ask from the provider that holds the lane", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane();
    const container = mount();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };

    await act(async () => {
      container.root.render(
        hydratedExternalApp(lane, snapshots, "visible", refresh),
      );
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-1");

    await act(async () => {
      lane.invalidate(["task", "t1"]);
      await settlePromiseHandlers();
    });

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("stays silent before anything has published the key", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    // A first mount: streaming SSR, or a reader outside every hydration
    // boundary. The payload is already on its way, so there is nothing to ask
    // for — this read waits in silence, exactly as it did before `refresh`.
    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();

    expect(refresh).not.toHaveBeenCalled();
  });

  it("asks again when a reader re-reads a wait nobody has filled", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    lane.invalidate(["task", "t1"]);

    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(1);

    // Why the ask hangs off the read and not off the wait: a navigation
    // discards a pending `router.refresh()` ("Navigations take priority over
    // any pending actions"), so the wait made before it would never be filled.
    // The reveal's re-read finds the same unsettled wait and asks again.
    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();

    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("never asks for a value that is already there", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });

    void readOrCreate<string>(lane, ["task", "t1"], external);
    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();

    expect(refresh).not.toHaveBeenCalled();
  });

  it("never asks while a write of the client's own is in flight", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });
    const arriving = deferred<string>();

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });

    // An unsettled entry is not by itself a reason to ask: this one is a client
    // write waiting on its own promise, and it will answer for itself.
    const written = lane.set(["task", "t1"], arriving.promise);

    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();
    expect(refresh).not.toHaveBeenCalled();

    arriving.resolve("client");
    await expect(written).resolves.toEqual({
      revision: expect.any(Number),
      data: "client",
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("asks once for everything one run invalidated", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [
        { key: ["task", "t1"], data: "one" },
        { key: ["task", "t2"], data: "two" },
        { key: ["task", "t3"], data: "three" },
      ],
    });
    lane.invalidateAll(["task"]);

    for (const id of ["t1", "t2", "t3"]) {
      void readOrCreate<string>(lane, ["task", id], external);
    }

    await flushMicrotasks();

    // One `router.refresh()` re-renders the route that owns all three, so N
    // keys and N readers in one run are one thing to ask for.
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("asks once per tick, not once per lifetime", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    lane.invalidate(["task", "t1"]);

    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();

    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();

    // Nothing is tracked across ticks: `refresh` returns `void`, so there is no
    // completion to observe, and guessing one from the next publication is
    // wrong — a navigation's payload need not carry this key at all.
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("waits out the timeout when the lane has no ask", async () => {
    vi.useFakeTimers();

    const lane = createLane();

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    lane.invalidate(["task", "t1"]);

    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));

    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT);
    await flushMicrotasks();

    expect(waiting.status).toBe("rejected");
    expect(waiting.error).toBeInstanceOf(LaneExternalTimeoutError);
  });

  it("asks again after a timeout once the key is invalidated", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    lane.invalidate(["task", "t1"]);

    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT);
    await flushMicrotasks();
    expect(waiting.status).toBe("rejected");
    expect(refresh).toHaveBeenCalledTimes(1);


    track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(1);

    lane.invalidate(["task", "t1"]);
    const retried = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();

    expect(retried.status).toBe("pending");
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("asks after an invalidation nobody was subscribed for", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });

    // No reader, so nothing is notified and nothing re-reads — the shell has to
    // survive on its own and keep the fact that an owner fills this key, or the
    // read at the next reveal would look like a first mount and wait in silence.
    lane.invalidate(["task", "t1"]);
    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("asks after a remove, which drops the value and not the fact", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    lane.remove(["task", "t1"]);

    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("asks when the value was collected rather than discarded", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });
    const refs = controllableRefs();
    setExternalRefFactory(refs.factory);

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    refs.collect();

    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("asks again while a subscribed reader is still waiting", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    const unsubscribe = subscribe(lane, ["task", "t1"]);
    lane.invalidate(["task", "t1"]);

    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(1);

    // A `router.refresh()` that a navigation aborted leaves the wait unfilled
    // and the reader suspended — and a suspended reader does not read again on
    // its own. The lane looks again on an interval for as long as someone is
    // subscribed to the wait.
    await vi.advanceTimersByTimeAsync(REASK_INTERVAL);
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(REASK_INTERVAL);
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(3);

    // The answer ends it: the publication settles the wait, and the next look
    // finds nothing waiting.
    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published again" }],
    });
    await vi.advanceTimersByTimeAsync(REASK_INTERVAL * 2);
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(3);

    unsubscribe();
  });

  it("does not ask again for a wait nobody is subscribed to", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    lane.invalidate(["task", "t1"]);

    // A wait with no subscriber is a hidden tree's, or a departed reader's.
    // Its reveal reads and asks for itself; the lane does not on its behalf.
    void readOrCreate<string>(lane, ["task", "t1"], external);
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(REASK_INTERVAL * 3);
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("stops asking again once the wait has timed out", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    const unsubscribe = subscribe(lane, ["task", "t1"]);
    lane.invalidate(["task", "t1"]);

    readOrCreate<string>(lane, ["task", "t1"], external).catch(() => {});
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT);
    await flushMicrotasks();
    const asked = refresh.mock.calls.length;
    expect(asked).toBeGreaterThan(1);
    expect(asked).toBeLessThanOrEqual(1 + EXTERNAL_TIMEOUT / REASK_INTERVAL);

    // Rejected: nothing is waiting, so nothing is asked for until the key is
    // retried.
    await vi.advanceTimersByTimeAsync(REASK_INTERVAL * 2);
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(asked);

    unsubscribe();
  });
});

describe("converging on the answer", () => {
  it("keeps a visible reader on the old value until the publication lands", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });
    const container = mount();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, snapshots, "visible"));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-1");

    await act(async () => {
      lane.invalidate(["task", "t1"]);
      await settlePromiseHandlers();
    });

    // The reader re-read in its own transition, so the committed frame is still
    // what it had — the boundary never falls back — while the ask goes out.
    // (React does *render* the fallback in a transition it will not commit, so
    // the committed DOM, not the render counter, is what says this.)
    expect(container.element.textContent).toBe("server-1");
    expect(valueElement(container.element).style.display).toBe("");
    expect(refresh).toHaveBeenCalledTimes(1);

    // What `refresh` gets the owner to do, done by hand.
    await act(async () => {
      hydrateMany(lane, {
        entries: [{ key: ["task", "t1"], data: "server-2" }],
      });
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("server-2");
    // The publication resolved the wait itself, through the abort channel —
    // no reader was made to `setState` out of a suspended read.
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("leaves a hidden reader alone until the reveal asks for it", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });
    const container = mount();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, snapshots, "visible"));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-1");

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, snapshots, "hidden"));
      await settlePromiseHandlers();
    });

    const fallbacksBeforeHidden = fallbackRenders;

    await act(async () => {
      lane.invalidate(["task", "t1"]);
      await settlePromiseHandlers();
    });

    // A hidden reader is unsubscribed and does not render, so marking its key
    // stale does nothing at all — no re-read, no ask, no route re-render for a
    // screen nobody is looking at.
    expect(refresh).not.toHaveBeenCalled();
    expect(fallbackRenders).toBe(fallbacksBeforeHidden);

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, snapshots, "visible"));
      await settlePromiseHandlers();
    });

    // The reveal is a new appearance with nothing to show, so it suspends —
    // and that read is what asks.
    expect(container.element.textContent).toContain("loading");
    expect(fallbackRenders).toBeGreaterThan(fallbacksBeforeHidden);
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => {
      hydrateMany(lane, {
        entries: [{ key: ["task", "t1"], data: "server-2" }],
      });
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("server-2");
  });
});

describe("retention of an external entry", () => {
  it.each([
    ["warmTime, when no reader ever committed", false],
    ["gcTime, when the last reader leaves", true],
  ])("collects a timed-out wait after its %s", async (_, committed) => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane(
      committed
        ? { gcTime: 1_000, refresh, warmTime: Infinity }
        : { gcTime: Infinity, refresh, warmTime: 1_000 },
    );
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "published" }],
    };

    hydrateMany(lane, snapshots);
    const unsubscribe = committed
      ? subscribe(lane, ["task", "t1"])
      : undefined;
    lane.invalidate(["task", "t1"]);

    const failed = readOrCreate<string>(lane, ["task", "t1"], external);
    track(failed);
    await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT);
    unsubscribe?.();
    refresh.mockClear();

    await vi.advanceTimersByTimeAsync(999);
    expect(readOrCreate<string>(lane, ["task", "t1"], external)).toBe(failed);

    await vi.advanceTimersByTimeAsync(1);
    const revisit = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();

    // The shell outlived it: this is still a key with an owner to ask.
    expect(revisit.status).toBe("pending");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("is exempt from the lane's own collection", async () => {
    vi.useFakeTimers();

    const lane = createLane({ gcTime: 1_000 });

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });

    // A client-owned key losing its last subscriber is what arms the lane-wide
    // sweep; the external entry is idle throughout and must survive it.
    subscribe(lane, ["__churn__"])();
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(
      readOrCreate<string>(lane, ["task", "t1"], external),
    ).resolves.toEqual({ revision: expect.any(Number), data: "published" });
  });

  it("serves a value that is still reachable", async () => {
    const lane = createLane();
    setExternalRefFactory(controllableRefs().factory);

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });

    await expect(
      readOrCreate<string>(lane, ["task", "t1"], external),
    ).resolves.toEqual({ revision: expect.any(Number), data: "published" });
  });

  it("reads a collected value as an absent one and waits again", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const refs = controllableRefs();
    setExternalRefFactory(refs.factory);

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });
    await expect(
      readOrCreate<string>(lane, ["task", "t1"], external),
    ).resolves.toEqual({ revision: expect.any(Number), data: "published" });

    // What a collection leaves behind: the shell, pointing at nothing. Both
    // states are correct by design, so a reader has to handle this one as
    // "not here" rather than as an error.
    refs.collect();

    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();
    expect(waiting.status).toBe("pending");

    // And the key is filled by the same thing that filled it the first time.
    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "republished" }],
    });

    await expect(
      readOrCreate<string>(lane, ["task", "t1"], external),
    ).resolves.toEqual({ revision: expect.any(Number), data: "republished" });
  });

  it("holds a client-owned entry strongly, whatever external entries do", async () => {
    const lane = createLane();
    const refs = controllableRefs();
    setExternalRefFactory(refs.factory);
    const loader = vi.fn(async () => "loaded");

    await readOrCreate(lane, ["task", "t1"], loader);
    refs.collect();

    await expect(readOrCreate(lane, ["task", "t1"], loader)).resolves.toEqual({ revision: expect.any(Number),
      data: "loaded",
    });
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("tethers what it published to the payload it came from", async () => {
    const lane = createLane();
    const snapshots: LaneHydrationSnapshots = {
      entries: [
        { key: ["task", "t1"], data: "one" },
        { key: ["task", "t2"], data: "two" },
      ],
    };

    hydrateMany(lane, snapshots);

    // The strong reference that keeps a published value alive for as long as
    // the framework holds the payload — the reason an external entry can afford
    // to hold it weakly.
    const tethered = publishedBy(snapshots);

    expect(tethered).toHaveLength(2);
    await expect(Promise.all(tethered ?? [])).resolves.toEqual([
      { revision: expect.any(Number), data: "one" },
      { revision: expect.any(Number), data: "two" },
    ]);
    expect(tethered?.[0]).toBe(
      readOrCreate<string>(lane, ["task", "t1"], external),
    );
  });

  it("hangs a second lane's copies off the same payload", async () => {
    const lane = createLane();
    const other = createLane();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "published" }],
    };

    hydrateMany(lane, snapshots);
    hydrateMany(other, snapshots);

    // One payload, two stores: each lane's copy has its own seat in the one
    // bucket, and a write to one lane's key leaves the other's alone.
    const tethered = publishedBy(snapshots);

    expect(tethered).toHaveLength(2);
    expect(tethered?.[0]).toBe(
      readOrCreate<string>(lane, ["task", "t1"], external),
    );

    const written = other.set(["task", "t1"], "client");

    expect(publishedBy(snapshots)).toHaveLength(2);
    expect(publishedBy(snapshots)?.[1]).toBe(written);
    await expect(
      readOrCreate<string>(lane, ["task", "t1"], external),
    ).resolves.toEqual({ revision: expect.any(Number), data: "published" });
  });

  it("seats a client `set` where the value it overwrote sat", async () => {
    const lane = createLane();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "published" }],
    };

    hydrateMany(lane, snapshots);
    const written = lane.set(["task", "t1"], "client");

    // A write has no payload of its own behind it. It gets the one it
    // overwrote: the promise the entry now holds is the promise the payload
    // holds, so the write lives exactly as long as the value it replaced would
    // have.
    expect(publishedBy(snapshots)).toHaveLength(1);
    expect(publishedBy(snapshots)?.[0]).toBe(written);
    expect(readOrCreate<string>(lane, ["task", "t1"], external)).toBe(written);
    await expect(written).resolves.toEqual({
      revision: expect.any(Number),
      data: "client",
    });
  });

  it("seats an `update` the same way", async () => {
    const lane = createLane();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "published" }],
    };

    hydrateMany(lane, snapshots);
    const updated = lane.update<string>(
      ["task", "t1"],
      (task) => `${task}+edited`,
    );

    // The seat takes the promise readers hold — the caller's `updated` reports
    // the outcome of its own write instead (see `superseded-read.test.ts`).
    expect(publishedBy(snapshots)).toHaveLength(1);
    expect(publishedBy(snapshots)?.[0]).toBe(
      readOrCreate<string>(lane, ["task", "t1"], external),
    );
    await expect(updated).resolves.toEqual({
      revision: expect.any(Number),
      data: "published+edited",
    });
  });

  it("keeps one seat per key, so appends do not pile up behind the payload", async () => {
    const lane = createLane();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["tasks"], data: ["page-1"] }],
    };

    hydrateMany(lane, snapshots);

    // What `useInfiniteLane` does to a published first page: appends are
    // `update` calls. The payload ends up holding the entry's current value,
    // not the history of everything that stood there.
    lane.update<string[]>(["tasks"], (pages) => [...pages, "page-2"]);
    const appended = lane.update<string[]>(["tasks"], (pages) => [
      ...pages,
      "page-3",
    ]);

    const held = readOrCreate<string[]>(lane, ["tasks"], external);

    expect(publishedBy(snapshots)).toHaveLength(1);
    expect(publishedBy(snapshots)?.[0]).toBe(held);
    await expect(held).resolves.toEqual(await appended);
    await expect(held).resolves.toEqual({
      revision: expect.any(Number),
      data: ["page-1", "page-2", "page-3"],
    });
  });

  it("loses a client write with the payload it overwrote", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane({ refresh });
    const refs = controllableRefs();
    setExternalRefFactory(refs.factory);
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "published" }],
    };

    hydrateMany(lane, snapshots);
    lane.set(["task", "t1"], "client");

    // The framework drops the payload: the bucket goes, and the seat the write
    // was sitting in goes with it. Nothing here distinguishes the write from
    // the publication — that is the rule.
    refs.collect();

    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();

    expect(waiting.status).toBe("pending");
    // The shell still says an owner fills this key, so the read asks for it —
    // and the owner is re-fetching this data anyway, having dropped the payload.
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("moves to the new payload when the key is published again", async () => {
    const lane = createLane();
    const first: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };
    const second: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-2" }],
    };

    hydrateMany(lane, first);
    hydrateMany(lane, second);

    const republished = readOrCreate<string>(lane, ["task", "t1"], external);

    expect(publishedBy(second)?.[0]).toBe(republished);
    expect(publishedBy(first)?.[0]).not.toBe(republished);

    const written = lane.set(["task", "t1"], "client");

    // A write goes where the value it overwrote came from. The superseded
    // payload keeps holding only what it published, and dies with the
    // navigation that dropped it — the write is not tied to it any more.
    expect(publishedBy(second)?.[0]).toBe(written);
    expect(publishedBy(first)).toHaveLength(1);
    expect(publishedBy(first)?.[0]).not.toBe(written);
    await expect(Promise.all(publishedBy(first) ?? [])).resolves.toEqual([
      { revision: expect.any(Number), data: "server-1" },
    ]);
  });

  it("holds a write that arrives after the payload is gone by its readers alone", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const refs = controllableRefs();
    setExternalRefFactory(refs.factory);
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "published" }],
    };

    hydrateMany(lane, snapshots);
    refs.collect();

    // The edge of the rule: there is no seat left to take, so the write is
    // reachable from the slot and from whoever reads it, and from nothing else.
    const written = lane.set(["task", "t1"], "client");

    expect(readOrCreate<string>(lane, ["task", "t1"], external)).toBe(written);
    expect(publishedBy(snapshots)).toHaveLength(1);
    expect(publishedBy(snapshots)?.[0]).not.toBe(written);

    // When the readers go, so does it — and the read that finds it gone asks
    // the owner, which is where a dropped payload leaves this key anyway.
    refs.collect();

    const waiting = track(readOrCreate<string>(lane, ["task", "t1"], external));
    await flushMicrotasks();

    expect(waiting.status).toBe("pending");
  });
});

describe("an external reader", () => {
  it("shows the boundary's fallback until the key is published", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const container = mount();

    await act(async () => {
      container.root.render(externalApp(lane));
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("loading");

    // A reader that has not committed has no subscription to notify — but every
    // render attempt re-runs the `useState` initializer, so it reads whatever
    // the store holds by then. The publication lands, the tree re-renders, and
    // the read is the published value with no loader anywhere in sight.
    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "published" }],
    });

    await act(async () => {
      container.root.render(externalApp(lane));
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("published");
  });

  it("resolves in its own boundary when a publication elsewhere lands", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const container = mount();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };

    // The outside reader: its own Suspense boundary, no hydration boundary above
    // it, so nothing re-renders it when the payload lands and it holds no
    // subscription to be notified through. The wait it suspended on is the only
    // channel that reaches it.
    await act(async () => {
      container.root.render(outsideReaderApp(lane, snapshots));
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toContain("loading");

    // Only as far as the publish macrotask — nowhere near the timeout.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toContain("server-1");
    expect(container.element.textContent).not.toContain("loading");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["", (element: React.ReactElement) => element],
    [" in StrictMode", strict],
  ])("reaches the error boundary when nothing is ever published%s", async (_, wrap) => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});

    const lane = createLane();
    const container = mount();
    const render = (attempt: number) =>
      act(async () => {
        container.root.render(
          wrap(
            React.createElement(ErrorBoundary, { key: attempt }, externalApp(lane)),
          ),
        );
        await settlePromiseHandlers();
      });

    await render(1);
    expect(container.element.textContent).toBe("loading");

    // The reader never committed, so React's retry starts it over and it reads
    // the key again: that read has to be handed the failure, not a new wait.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EXTERNAL_TIMEOUT);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("error: LaneExternalTimeoutError");

    // Resetting the boundary only reads again. The retry is the invalidate.
    await render(2);
    expect(container.element.textContent).toBe("error: LaneExternalTimeoutError");

    lane.invalidate(["task", "t1"]);
    await render(3);
    expect(container.element.textContent).toBe("loading");

    await act(async () => {
      hydrateMany(lane, {
        entries: [{ key: ["task", "t1"], data: "late" }],
      });
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("late");
  });

  it("goes on waiting when a write to the unpublished key fails", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const container = mount();

    await act(async () => {
      container.root.render(
        React.createElement(ErrorBoundary, null, externalApp(lane)),
      );
      await settlePromiseHandlers();
    });

    // The failure is the writer's to handle. The reader asked for the
    // publication, which may well be on its way.
    await act(async () => {
      const failed = new Error("save failed");
      await expect(
        lane.set(["task", "t1"], Promise.reject(failed)),
      ).rejects.toBe(failed);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("loading");

    await act(async () => {
      hydrateMany(lane, {
        entries: [{ key: ["task", "t1"], data: "published" }],
      });
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("published");
  });

  it("mounts on the seed a boundary above it published", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const container = mount();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, snapshots, "visible"));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });

    // The boundary suspends until its publish has landed, so the reader's first
    // read is already the seed: no wait is ever created.
    expect(container.element.textContent).toBe("server-1");
  });

  it("converges on a republish while it is visible", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const container = mount();
    const first: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };
    const second: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-2" }],
    };

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, first, "visible"));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-1");

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, second, "visible"));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("server-2");
  });

  it("reveals a republish that landed while hidden with no fallback", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const container = mount();
    const first: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };
    const second: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-2" }],
    };

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, first, "visible"));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-1");

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, first, "hidden"));
      await settlePromiseHandlers();
    });

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, second, "hidden"));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });

    const fallbacksBeforeReveal = fallbackRenders;

    // The reveal adopts the seed through the hydration source switch, in the
    // revealing render, so nothing loading is ever shown. This is where that
    // guarantee lives: `external` is what makes a reader a consumer of the
    // publication lineage at all, and a client-owned read of a seeded key
    // converges through the reveal reconciliation instead (see
    // activity.test.ts). The read *paths* still know nothing — the loader
    // decides who is woken, never how the entry is read.
    await act(async () => {
      container.root.render(hydratedExternalApp(lane, second, "visible"));
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("server-2");
    expect(fallbackRenders).toBe(fallbacksBeforeReveal);
    expect(valueElement(container.element).style.display).toBe("");
  });

  it("drops to the fallback when the revealed value has been collected", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const refs = controllableRefs();
    setExternalRefFactory(refs.factory);
    const container = mount();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, snapshots, "visible"));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-1");

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, snapshots, "hidden"));
      await settlePromiseHandlers();
    });

    // The store's copy is gone while the tree is hidden. The reader's own
    // committed promise is a strong reference in real life — this is the state
    // where the *store* has nothing to hand the reveal, which the layout
    // reconciliation turns into a fresh wait rather than a stale frame.
    refs.collect();

    await act(async () => {
      container.root.render(hydratedExternalApp(lane, snapshots, "visible"));
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toContain("loading");

    hydrateMany(lane, {
      entries: [{ key: ["task", "t1"], data: "server-2" }],
    });
    await act(async () => {
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("server-2");
  });
});

/**
 * A republication is a source change that leaves the key and the lane exactly
 * as they were — the one shape that lands on the seam between the two halves of
 * a reader's subscription (opened in a layout effect, closed in the matching
 * passive one, and React runs an arriving layout effect before a departing
 * passive cleanup). What the reader has to come out of it with is one live
 * subscription: the channel every client write and every owner-ask travels on
 * afterwards, and the one thing the render-time source switch cannot supply.
 */
describe("a reader across a republication", () => {
  it("takes a client write after a republication", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const container = mount();

    await act(async () => {
      container.root.render(republishApp(lane, published("server-1")));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-1");

    // The navigation: a new snapshots object for the same key. This much
    // converges through the render-time source switch, which needs no
    // subscription at all.
    await act(async () => {
      container.root.render(republishApp(lane, published("server-2")));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-2");

    // And this is what does need one: a write notifies subscribers and reaches
    // nobody else. A reader left subscribed to nothing sits on `server-2`.
    await act(async () => {
      await lane.set(["task", "t1"], "client-3");
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("client-3");
  });

  it("asks the owner after a republication, once, and stops when it leaves", async () => {
    vi.useFakeTimers();

    const refresh = vi.fn();
    const lane = createLane();
    const container = mount();

    await act(async () => {
      container.root.render(
        republishApp(lane, published("server-1"), { refresh }),
      );
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    await act(async () => {
      container.root.render(
        republishApp(lane, published("server-2"), { refresh }),
      );
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-2");

    // The ask hangs off the re-read, and the re-read off the notification: an
    // invalidation nobody is subscribed for asks nobody for anything.
    await act(async () => {
      lane.invalidate(["task", "t1"]);
      await settlePromiseHandlers();
    });

    expect(refresh).toHaveBeenCalledTimes(1);

    // The other end of "exactly one". Unmounting closes every subscription the
    // reader opened, so nothing answers the next invalidation; a second one
    // left open would answer it from a tree that is gone.
    await act(() => {
      container.root.unmount();
    });
    roots.splice(roots.indexOf(container.root), 1);

    await act(async () => {
      hydrateMany(lane, {
        entries: [{ key: ["task", "t1"], data: "server-3" }],
      });
      lane.invalidate(["task", "t1"]);
      await settlePromiseHandlers();
    });

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("leaves a client-owned reader's subscription alone", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const loader = vi.fn(async () => "client-1");
    const container = mount();

    // A client-owned read is not a consumer of the publication lineage, so a
    // republication is not a source change for it — its effects keep the key
    // object they had and never re-run. Asserted from outside, as a fact about
    // what still reaches the reader rather than about which deps moved.
    await act(async () => {
      container.root.render(
        republishApp(lane, published("server-1"), { id: "client", loader }),
      );
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("client-1");

    await act(async () => {
      container.root.render(
        republishApp(lane, published("server-2"), { id: "client", loader }),
      );
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });

    await act(async () => {
      await lane.set(["task", "client"], "client-2");
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("client-2");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("opens one subscription across a republication under StrictMode", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const container = mount();

    // StrictMode drives the same pair of effects out of step from the other
    // side — a layout create against a layout destroy that does not exist, with
    // the passive cleanup in between — so both orderings meet in this reader.
    await act(async () => {
      container.root.render(strict(republishApp(lane, published("server-1"))));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    await act(async () => {
      container.root.render(strict(republishApp(lane, published("server-2"))));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-2");

    await act(async () => {
      await lane.set(["task", "t1"], "client-3");
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("client-3");
  });

  it("re-subscribes at a reveal that follows a republication", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const container = mount();
    const second = published("server-2");

    await act(async () => {
      container.root.render(republishApp(lane, published("server-1")));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });
    expect(container.element.textContent).toBe("server-1");

    await act(async () => {
      container.root.render(republishApp(lane, second));
      await settlePromiseHandlers();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settlePromiseHandlers();
    });

    // Hiding tears down both halves; the reveal re-creates the layout half over
    // a passive half that is gone. The subscription being closed on the way in
    // is the one the republication opened, which is what makes this the case
    // the open guard has to read correctly from both directions.
    await act(async () => {
      container.root.render(republishApp(lane, second, { mode: "hidden" }));
      await settlePromiseHandlers();
    });

    const fallbacksBeforeReveal = fallbackRenders;

    await act(async () => {
      container.root.render(republishApp(lane, second, { mode: "visible" }));
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("server-2");
    expect(fallbackRenders).toBe(fallbacksBeforeReveal);

    await act(async () => {
      await lane.set(["task", "t1"], "client-3");
      await settlePromiseHandlers();
    });

    expect(container.element.textContent).toBe("client-3");
  });
});

/**
 * Type-level expectations. Never called — `pnpm typecheck` is what enforces
 * them, which is where the external read's shape is meant to fail: it carries no
 * option a loader would answer to, so writing one is an error at the definition.
 */
function typeExpectations(lane: Lane, enabled: boolean): void {
  type Task = { id: string; title: string };

  const detail = laneRead<Task>({ key: ["task", "t1"], loader: external });

  expectTypeOf(detail).toExtend<LaneExternalReadSpec<Task>>();
  // The key is tagged exactly as a client read's is, so the write side is
  // unchanged — and `T` travels to `useLane` through it.
  expectTypeOf(detail.key).toEqualTypeOf<LaneKeyOf<Task>>();

  // One return shape for every read: an external one carries `invalidate` and
  // `startInvalidationTransition` like any other, because it converges like any
  // other — the client says "stale", Lane asks the owner. The resolved value is
  // the ordinary `LaneRead` — `revision` included, though on an external entry
  // it is the publication's identity rather than the content's (see the type's
  // docs).
  expectTypeOf(useLane(detail)).toEqualTypeOf<LaneResult<Task>>();
  expectTypeOf(useLanePromise(detail)).toEqualTypeOf<Promise<LaneRead<Task>>>();

  const gated = laneRead<Task>({
    key: ["task", "t1"],
    loader: enabled ? external : undefined,
  });
  expectTypeOf(useLane(gated)).toEqualTypeOf<LaneGatedResult<Task>>();
  expectTypeOf(gated.key).toEqualTypeOf<LaneKeyOf<Task>>();

  // @ts-expect-error — freshness is a loader's business, and there is no loader.
  laneRead<Task>({ key: ["task", "t1"], loader: external, staleTime: 60_000 });
  // @ts-expect-error — same for every revalidation trigger,
  laneRead<Task>({ key: ["task", "t1"], loader: external, refetchOnMount: true });
  // @ts-expect-error — and for what a loader would be handed.
  laneRead<Task>({ key: ["task", "t1"], loader: external, loaderMeta: undefined });

  // @ts-expect-error — prefetch runs a loader; this read is filled by its owner.
  lane.prefetch(detail);

  // The write side is open and checked exactly as a client-owned key's is.
  lane.set(detail.key, { id: "t1", title: "Write" });
  // @ts-expect-error — against what the key says it holds.
  lane.set(detail.key, { id: "t1" });
}

void typeExpectations;

type Tracked<T> = {
  status: "pending" | "fulfilled" | "rejected";
  value: T | undefined;
  error: unknown;
};

/**
 * The promise cache protocol's fields, read off a promise — how "fulfilled at
 * creation, no microtask in between" is assertable at all (see
 * promise-protocol.test.ts).
 */
function stamps<T>(promise: Promise<T>): Promise<T> & { status?: string } {
  return promise as Promise<T> & { status?: string };
}

/**
 * Observe a promise without awaiting it — a wait that never settles is the
 * normal state here, so "still pending" has to be assertable.
 */
function track<T>(promise: Promise<T>): Tracked<T> {
  const tracked: Tracked<T> = {
    error: undefined,
    status: "pending",
    value: undefined,
  };

  promise.then(
    (value) => {
      tracked.status = "fulfilled";
      tracked.value = value;
    },
    (error: unknown) => {
      tracked.status = "rejected";
      tracked.error = error;
    },
  );

  return tracked;
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

/**
 * The `WeakRef` stand-in: a reference the test can kill on demand. Collection is
 * not schedulable, but "the value is gone" is a state the store has to serve
 * correctly, and this is the only way to be at that moment on purpose.
 */
function controllableRefs() {
  const refs: { collected: boolean }[] = [];

  return {
    collect() {
      for (const ref of refs) {
        ref.collected = true;
      }
    },
    factory: <T extends object>(value: T) => {
      const ref = { collected: false };
      refs.push(ref);

      return { deref: () => (ref.collected ? undefined : value) };
    },
  };
}

function Probe({ spec }: { spec: LaneExternalReadSpec<string> }) {
  const { promise } = useLane(spec);

  return React.createElement(
    "div",
    { "data-testid": "value" },
    React.use(promise).data,
  );
}

class ErrorBoundary extends React.Component<
  { children?: React.ReactNode },
  { error: Error | undefined }
> {
  state: { error: Error | undefined } = { error: undefined };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    return this.state.error
      ? `error: ${this.state.error.name}`
      : this.props.children;
  }
}

function Fallback() {
  fallbackRenders += 1;

  return React.createElement("span", null, "loading");
}

const taskRead = laneRead<string>({ key: ["task", "t1"], loader: external });

function externalApp(lane: Lane): React.ReactElement {
  return React.createElement(LaneProvider, {
    lane,
    children: React.createElement(
      React.Suspense,
      { fallback: React.createElement(Fallback) },
      React.createElement(Probe, { spec: taskRead }),
    ),
  });
}

/**
 * A reader with no publication above it, in a boundary of its own, beside a
 * hydration boundary that seeds its key. Nothing connects the two but the store.
 */
function outsideReaderApp(
  lane: Lane,
  snapshots: LaneHydrationSnapshots,
): React.ReactElement {
  return React.createElement(LaneProvider, {
    lane,
    children: React.createElement(
      React.Fragment,
      null,
      React.createElement(
        React.Suspense,
        { fallback: React.createElement(Fallback) },
        React.createElement(Probe, { spec: taskRead }),
      ),
      React.createElement(
        React.Suspense,
        { fallback: React.createElement("span", null, "publishing") },
        React.createElement(LaneHydration, {
          children: React.createElement("span", null, ""),
          snapshots,
        }),
      ),
    ),
  });
}

function hydratedExternalApp(
  lane: Lane,
  snapshots: LaneHydrationSnapshots,
  mode: Mode,
  refresh?: () => void,
): React.ReactElement {
  return React.createElement(LaneProvider, {
    lane,
    refresh,
    children: React.createElement(React.Activity, {
      children: React.createElement(
        React.Suspense,
        { fallback: React.createElement(Fallback) },
        React.createElement(LaneHydration, {
          children: React.createElement(Probe, { spec: taskRead }),
          snapshots,
        }),
      ),
      mode,
    }),
  });
}

/** One publication of one key — the payload shape a navigation re-delivers. */
function published(data: string): LaneHydrationSnapshots {
  return { entries: [{ key: ["task", "t1"], data }] };
}

/**
 * The reader an application writes, with its key built during render. `useLane`
 * keeps, for its effects, the key object from the render it last switched
 * source on — so a fresh one per render makes a republication exactly what
 * replaces it, and the subscription effects see a dep tuple that moved.
 * (`taskRead` above is the other shape, one key object for the module's
 * lifetime, whose effects a republication never reaches.)
 */
function RepublishProbe({
  id,
  loader,
}: {
  id: string;
  loader: LaneLoader<string>;
}) {
  const { promise } = useLane({ key: ["task", id], loader });

  return React.createElement(
    "div",
    { "data-testid": "value" },
    React.use(promise).data,
  );
}

function republishApp(
  lane: Lane,
  snapshots: LaneHydrationSnapshots,
  {
    id = "t1",
    loader = external,
    mode = "visible",
    refresh,
  }: {
    id?: string;
    loader?: LaneLoader<string>;
    mode?: Mode;
    refresh?: () => void;
  } = {},
): React.ReactElement {
  return React.createElement(LaneProvider, {
    lane,
    refresh,
    children: React.createElement(React.Activity, {
      children: React.createElement(
        React.Suspense,
        { fallback: React.createElement(Fallback) },
        React.createElement(LaneHydration, {
          children: React.createElement(RepublishProbe, { id, loader }),
          snapshots,
        }),
      ),
      mode,
    }),
  });
}

function strict(element: React.ReactElement): React.ReactElement {
  return React.createElement(React.StrictMode, null, element);
}

function mount(): { element: HTMLDivElement; root: Root } {
  const element = document.createElement("div");
  const root = createRoot(element);

  document.body.append(element);
  roots.push(root);

  return { element, root };
}

function valueElement(container: HTMLElement): HTMLElement {
  const element = container.querySelector('[data-testid="value"]');

  if (!(element instanceof HTMLElement)) {
    throw new Error("Missing the probe's value element");
  }

  return element;
}

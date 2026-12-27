/**
 * What a key holds after a `set(key, promise)` or an `update` that failed.
 *
 * A failed write changed nothing, so the key goes on holding what the write
 * replaced — which is not always the last fulfilled value: an external entry
 * keeps none, and an earlier write in the same run may have landed while this
 * one was already in front of it.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { setExternalRefFactory } from "../core";
import { hydrateMany, publishedBy } from "../hydrate";
import { createLane, external } from "../index";
import type { Lane, LaneHydrationSnapshots, LaneKey } from "../types";
import { deferred, readOrCreate, resetVitest, subscribe } from "./test-utils";

const KEY: LaneKey = ["k"];
const FAILED = new Error("save failed");

afterEach(() => {
  setExternalRefFactory(undefined);
  resetVitest();
});

describe("a failed write to a client-owned key", () => {
  it("keeps the result of the update it was queued behind", async () => {
    const lane = await loaded("v0");
    const first = deferred<string>();

    lane.update(KEY, () => first.promise);
    const second = lane.update<string>(KEY, () => Promise.reject(FAILED));
    first.resolve("v1");

    await expect(second).resolves.toMatchObject({ data: "v1", error: FAILED });
    await expect(held(lane)).resolves.toMatchObject({ data: "v1", error: FAILED });
  });

  it("makes that result the one a failing reload and the next loader see", async () => {
    const lane = await loaded("v0");

    lane.update(KEY, async () => "v1");
    await lane.update<string>(KEY, () => Promise.reject(FAILED));

    const offline = new Error("offline");
    const loader = vi.fn(async (_: { current: unknown }) => {
      throw offline;
    });
    lane.invalidate(KEY);

    await expect(readOrCreate(lane, KEY, loader)).resolves.toMatchObject({
      data: "v1",
      error: offline,
    });
    expect(loader.mock.calls[0]?.[0].current).toBe("v1");
  });

  it("keeps it through two failures in a row", async () => {
    const lane = await loaded("v0");
    const again = new Error("failed again");

    lane.update(KEY, async () => "v1");
    lane.update(KEY, () => Promise.reject(FAILED))?.catch(() => {});
    await lane.update(KEY, () => Promise.reject(again));

    await expect(held(lane)).resolves.toMatchObject({ data: "v1", error: again });

    lane.invalidate(KEY);
    await expect(
      readOrCreate(lane, KEY, () => Promise.reject(new Error("offline"))),
    ).resolves.toMatchObject({ data: "v1" });
  });

  it("does not take the updates queued behind it along", async () => {
    const lane = await loaded("v0");

    const first = lane.update<string>(KEY, () => Promise.reject(FAILED));
    const second = lane.update<string>(KEY, (value) => `${value}+2`);

    // The caller of the write that failed is still told so.
    await expect(first).rejects.toBe(FAILED);
    await expect(second).resolves.toEqual({
      data: "v0+2",
      revision: expect.any(Number),
    });
  });

  it("keeps the earlier of two overlapping sets, whichever settles first", async () => {
    for (const order of ["earlier first", "later first"]) {
      const lane = await loaded("v0");
      const earlier = deferred<string>();
      const later = deferred<string>();

      lane.set(KEY, earlier.promise);
      const written = lane.set(KEY, later.promise);

      if (order === "earlier first") {
        earlier.resolve("v1");
        await earlier.promise;
        later.reject(FAILED);
      } else {
        later.reject(FAILED);
        await later.promise.catch(() => {});
        earlier.resolve("v1");
      }

      await expect(written).resolves.toMatchObject({ data: "v1", error: FAILED });
    }
  });

  it("serves the load an updater threw on, not a rejection", async () => {
    const lane = createLane();
    const first = deferred<string>();

    readOrCreate(lane, KEY, () => first.promise);
    const written = lane.update<string>(KEY, () => {
      throw FAILED;
    });
    first.resolve("v0");

    await expect(written).resolves.toMatchObject({ data: "v0", error: FAILED });
  });

  it("does not wait for a load the set aborted", async () => {
    const lane = await loaded("v0");

    lane.invalidate(KEY);
    // Never settles, and never looks at its `signal`.
    readOrCreate(lane, KEY, () => new Promise<string>(() => {}));

    await expect(lane.set(KEY, Promise.reject(FAILED))).resolves.toMatchObject({
      data: "v0",
      error: FAILED,
    });
  });

  it("keeps a value a fallback policy was serving, without storing it", async () => {
    const lane = createLane();
    const offline = new Error("offline");

    await readOrCreate(lane, KEY, () => Promise.reject(offline), {
      fallback: () => "substitute",
    });

    await expect(
      lane.update(KEY, () => Promise.reject(FAILED)),
    ).resolves.toMatchObject({ data: "substitute", error: FAILED });

    subscribe(lane, KEY);
    lane.invalidate(KEY);
    await expect(
      readOrCreate(lane, KEY, () => Promise.reject(offline)),
    ).rejects.toMatchObject({ cause: offline });
  });

  it("reverts a cancelled run to the last fulfilled value, without waiting", async () => {
    const lane = await loaded("v0");
    const second = deferred<string>();

    // The earlier write never settles.
    lane.set(KEY, new Promise<string>(() => {}));
    const written = lane.set(KEY, second.promise);
    lane.cancel(KEY);
    second.resolve("v2");

    await expect(written).resolves.toEqual({
      data: "v0",
      revision: expect.any(Number),
    });
  });
});

describe("a failed client write to a published key", () => {
  it("keeps the publication, under its revision and in its seat", async () => {
    const lane = createLane();
    const snapshots = publish(lane, "v0");
    const before = await heldPublication(lane);

    await expect(lane.set(KEY, Promise.reject(FAILED))).resolves.toEqual({
      data: "v0",
      error: FAILED,
      revision: before.revision,
    });
    await expect(heldPublication(lane)).resolves.toMatchObject({ data: "v0", error: FAILED });
    await expect(publishedBy(snapshots)?.[0]).resolves.toMatchObject({
      data: "v0",
      error: FAILED,
    });
  });

  it("keeps the update it was queued behind", async () => {
    const lane = createLane();
    // Held here, as the framework holds the payload on screen.
    const snapshots = publish(lane, "v0");

    lane.update(KEY, async () => "v1");
    const written = lane.update<string>(KEY, () => Promise.reject(FAILED));

    await expect(written).resolves.toMatchObject({ data: "v1", error: FAILED });
    expect(publishedBy(snapshots)).toHaveLength(1);
  });

  it("goes back to the publication when cancelled", async () => {
    const lane = createLane();
    const snapshots = publish(lane, "v0");
    const save = deferred<string>();

    const written = lane.set(KEY, save.promise);
    lane.cancel(KEY);
    save.resolve("v1");

    await expect(written).resolves.toEqual({
      data: "v0",
      revision: expect.any(Number),
    });
    expect(publishedBy(snapshots)).toHaveLength(1);
  });

  it("clears the error on the next write that lands", async () => {
    const lane = createLane();
    const snapshots = publish(lane, "v0");

    await lane.set(KEY, Promise.reject(FAILED));
    await lane.update<string>(KEY, (value) => `${value}+1`);

    await expect(heldPublication(lane)).resolves.toEqual({
      data: "v0+1",
      revision: expect.any(Number),
    });
    expect(publishedBy(snapshots)).toHaveLength(1);
  });

  it("rejects when the publication was already collected", async () => {
    let collected = false;
    setExternalRefFactory((value) => ({
      deref: () => (collected ? undefined : value),
    }));
    const lane = createLane();
    publish(lane, "v0");
    collected = true;

    await expect(lane.set(KEY, Promise.reject(FAILED))).rejects.toBe(FAILED);
  });

  it("leaves a publication that fails to its owner", async () => {
    const lane = createLane();
    publish(lane, "v0");
    publish(lane, Promise.reject(FAILED));

    await expect(heldPublication(lane)).rejects.toBe(FAILED);
  });
});

/** A key with a value and a reader — `invalidate` drops one nobody reads. */
async function loaded(value: string): Promise<Lane> {
  const lane = createLane();
  await readOrCreate(lane, KEY, async () => value);
  subscribe(lane, KEY);

  return lane;
}

function publish(lane: Lane, data: unknown): LaneHydrationSnapshots {
  const snapshots: LaneHydrationSnapshots = { entries: [{ data, key: KEY }] };
  hydrateMany(lane, snapshots);

  return snapshots;
}

/** What a reader of the key is handed now. */
function held(lane: Lane) {
  return readOrCreate<string>(lane, KEY, () => {
    throw new Error("the key was expected to hold something");
  });
}

function heldPublication(lane: Lane) {
  return readOrCreate<unknown>(lane, KEY, external as never);
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { readOrCreate } from "./test-utils";
import { hydrateMany, publishedBy } from "../hydrate";
import { createLane } from "../index";
import {
  deferred,
  resetVitest,
  settlePromiseHandlers,
  subscribeInvalidate,
  subscribeRemove,
} from "./test-utils";

afterEach(resetVitest);

const never = () => {
  throw new Error("the key was expected to hold something");
};

describe("set, update, and remove", () => {
  it("set replaces cache and notifies invalidate subscribers", async () => {
    const lane = createLane();
    const listener = vi.fn();
    const loader = vi.fn(async () => "loaded");

    lane.set(["tasks"], "old");
    subscribeInvalidate(lane, ["tasks"], listener);
    await expect(lane.set(["tasks"], "new")).resolves.toEqual({ revision: expect.any(Number), data: "new" });

    expect(listener).toHaveBeenCalledTimes(1);
    await expect(readOrCreate(lane, ["tasks"], loader)).resolves.toEqual({ revision: expect.any(Number), data: "new" });
    expect(loader).not.toHaveBeenCalled();
  });

  it("update chains from the current cached promise without storing a resolved value", async () => {
    const lane = createLane();
    const current = deferred<number>();
    const listener = vi.fn();

    lane.set(["count"], current.promise);
    subscribeInvalidate(lane, ["count"], listener);
    const updated = lane.update<number>(["count"], (value, entry) => {
      expect(entry.key).toEqual(["count"]);
      return value + 1;
    });

    expect(listener).toHaveBeenCalledTimes(1);
    current.resolve(1);

    await expect(updated).resolves.toEqual({ revision: expect.any(Number), data: 2 });
    await expect(readOrCreate(lane, ["count"], async () => 100)).resolves.toEqual({ revision: expect.any(Number), data: 2 });
  });

  it("update skips missing and rejected cache", async () => {
    const lane = createLane();
    const rejected = Promise.reject(new Error("network"));
    rejected.catch(() => undefined);

    expect(lane.update(["missing"], () => "ignored")).toBeUndefined();

    lane.set(["rejected"], rejected);
    await rejected.catch(() => undefined);
    await settlePromiseHandlers();

    expect(lane.update(["rejected"], () => "ignored")).toBeUndefined();
  });

  it("updateAll updates only matching cached entries and notifies those entries", async () => {
    const lane = createLane();
    const todoListener = vi.fn();
    const doneListener = vi.fn();
    const teamsListener = vi.fn();

    lane.set(["tasks", { status: "todo" }], 1);
    lane.set(["tasks", { status: "done" }], 10);
    lane.set(["teams"], 100);
    subscribeInvalidate(lane, ["tasks", { status: "todo" }], todoListener);
    subscribeInvalidate(lane, ["tasks", { status: "done" }], doneListener);
    subscribeInvalidate(lane, ["teams"], teamsListener);

    const updates = lane.updateAll<number>(["tasks"], (value) => value + 1);

    expect(updates).toHaveLength(2);
    expect(todoListener).toHaveBeenCalledTimes(1);
    expect(doneListener).toHaveBeenCalledTimes(1);
    expect(teamsListener).not.toHaveBeenCalled();
    await expect(Promise.all(updates)).resolves.toEqual(
      expect.arrayContaining([
        { revision: expect.any(Number), data: 2 },
        { revision: expect.any(Number), data: 11 },
      ]),
    );
    await expect(
      readOrCreate(lane, ["tasks", { status: "todo" }], async () => 0),
    ).resolves.toEqual({ revision: expect.any(Number), data: 2 });
    await expect(
      readOrCreate(lane, ["tasks", { status: "done" }], async () => 0),
    ).resolves.toEqual({ revision: expect.any(Number), data: 11 });
    await expect(
      readOrCreate(lane, ["teams"], async () => 0),
    ).resolves.toEqual({ revision: expect.any(Number), data: 100 });
  });

  it("updateAll leaves the entries it does not change alone", async () => {
    const lane = createLane();
    const listeners = { done: vi.fn(), todo: vi.fn() };
    const lists = { done: [{ id: "a" }], todo: [{ id: "b" }] };

    for (const status of ["todo", "done"] as const) {
      await readOrCreate(lane, ["tasks", status], async () => lists[status]);
      subscribeInvalidate(lane, ["tasks", status], listeners[status]);
    }
    const before = readOrCreate(lane, ["tasks", "todo"], never);

    // A new array for both; the same content for one of them.
    lane.updateAll<{ id: string }[]>(["tasks"], (tasks) =>
      tasks.filter(({ id }) => id !== "a"),
    );

    expect(listeners.done).toHaveBeenCalledTimes(1);
    expect(listeners.todo).not.toHaveBeenCalled();
    expect(readOrCreate(lane, ["tasks", "todo"], never)).toBe(before);
    await expect(
      readOrCreate(lane, ["tasks", "done"], never),
    ).resolves.toMatchObject({ data: [] });
  });

  it("an update that changes nothing keeps the error and the age of the value", async () => {
    vi.useFakeTimers();
    const lane = createLane();
    const offline = new Error("offline");

    await readOrCreate(lane, ["tasks"], async () => "v0");
    const listener = vi.fn();
    subscribeInvalidate(lane, ["tasks"], listener);
    lane.invalidate(["tasks"]);
    await readOrCreate(lane, ["tasks"], () => Promise.reject(offline));
    await vi.advanceTimersByTimeAsync(10_000);
    listener.mockClear();

    await expect(lane.update(["tasks"], (value) => value)).resolves.toMatchObject({
      data: "v0",
      error: offline,
    });
    expect(listener).not.toHaveBeenCalled();

    // Still ten seconds old, so a stale check still finds it stale.
    lane.invalidate(["tasks"], { onlyIf: "stale", staleTime: 5_000 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("an update that changes nothing keeps a published value's revision", async () => {
    const lane = createLane();
    const snapshots = { entries: [{ data: ["a"], key: ["tasks"] }] };
    hydrateMany(lane, snapshots);
    const [before] = publishedBy(snapshots) ?? [];

    lane.update<string[]>(["tasks"], (tasks) => [...tasks]);

    expect(publishedBy(snapshots)?.[0]).toBe(before);
  });

  it("an update of a settled key has landed when it returns", async () => {
    const lane = createLane();
    await readOrCreate(lane, ["count"], async () => 1);

    lane.update<number>(["count"], (value) => value + 1);
    const seen: number[] = [];
    lane.update<number>(["count"], (value) => {
      seen.push(value);
      return value + 1;
    });

    // No `await` since the first of the two.
    expect(seen).toEqual([2]);
  });

  it("an updater that throws fails its write, not its caller", async () => {
    const lane = createLane();
    const bug = new Error("bug");
    await readOrCreate(lane, ["count"], async () => 1);

    const written = lane.update<number>(["count"], () => {
      throw bug;
    });

    await expect(written).resolves.toMatchObject({ data: 1, error: bug });
  });

  it("remove clears cache, notifies remove subscribers, and does not notify invalidate subscribers", async () => {
    const lane = createLane();
    const removeListener = vi.fn();
    const invalidateListener = vi.fn();
    const loader = vi.fn(async () => "fresh");

    lane.set(["tasks"], "cached");
    subscribeRemove(lane, ["tasks"], removeListener);
    subscribeInvalidate(lane, ["tasks"], invalidateListener);

    lane.remove(["tasks"]);

    expect(removeListener).toHaveBeenCalledTimes(1);
    expect(invalidateListener).not.toHaveBeenCalled();
    await expect(readOrCreate(lane, ["tasks"], loader)).resolves.toEqual({ revision: expect.any(Number), data: "fresh" });
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("removeAll removes only matching entries and notifies remove subscribers", async () => {
    const lane = createLane();
    const todoRemoveListener = vi.fn();
    const doneRemoveListener = vi.fn();
    const teamsRemoveListener = vi.fn();
    const todoInvalidateListener = vi.fn();

    lane.set(["tasks", { status: "todo" }], "todo");
    lane.set(["tasks", { status: "done" }], "done");
    lane.set(["teams"], "teams");
    subscribeRemove(lane, ["tasks", { status: "todo" }], todoRemoveListener);
    subscribeRemove(lane, ["tasks", { status: "done" }], doneRemoveListener);
    subscribeRemove(lane, ["teams"], teamsRemoveListener);
    subscribeInvalidate(
      lane,
      ["tasks", { status: "todo" }],
      todoInvalidateListener,
    );

    lane.removeAll(["tasks"]);

    expect(todoRemoveListener).toHaveBeenCalledTimes(1);
    expect(doneRemoveListener).toHaveBeenCalledTimes(1);
    expect(teamsRemoveListener).not.toHaveBeenCalled();
    expect(todoInvalidateListener).not.toHaveBeenCalled();
    await expect(
      readOrCreate(lane, ["tasks", { status: "todo" }], async () => "todo-new"),
    ).resolves.toEqual({ revision: expect.any(Number), data: "todo-new" });
    await expect(
      readOrCreate(lane, ["tasks", { status: "done" }], async () => "done-new"),
    ).resolves.toEqual({ revision: expect.any(Number), data: "done-new" });
    await expect(
      readOrCreate(lane, ["teams"], async () => "teams-new"),
    ).resolves.toEqual({ revision: expect.any(Number), data: "teams" });
  });
});

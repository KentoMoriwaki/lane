// @vitest-environment jsdom

/**
 * What happens to a read the key has moved past while it was still in flight.
 *
 * A committed reader is subscribed, so a notification moves it on. A reader
 * suspended on its first load is not: React tries it again only when the promise
 * it suspended on settles. The promise the store hands to readers therefore ends
 * when its read is displaced — by the store, not by the loader noticing its
 * `signal` — and the loaders here never notice.
 *
 * The caller of `set` / `update` awaits something else, the outcome of its own
 * write, and that promise is left alone.
 */

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createLane,
  external,
  LaneProvider,
  useLane,
  useLanesAll,
} from "../index";
import type { Lane, LaneKey, LaneLoader, LaneRead } from "../types";
import {
  caughtMessage,
  deferred,
  readOrCreate,
  resetVitest,
  subscribe,
} from "./test-utils";

const KEY: LaneKey = ["k"];

const roots: Root[] = [];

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
  resetVitest();
});

describe("the promise a displaced read's readers hold", () => {
  it("follows a published value", async () => {
    const lane = createLane();
    const { loader } = deafLoader();

    const held = track(readOrCreate(lane, KEY, loader));
    const published = await lane.set(KEY, "published");
    await flushMicrotasks();

    // The same settlement as the store's own promise, revision included: a
    // reader that ends up holding either one holds the same content.
    expect(held.value).toEqual(published);
  });

  it("follows a published promise when that settles", async () => {
    const lane = createLane();
    const saving = deferred<string>();

    const held = track(readOrCreate(lane, KEY, deafLoader().loader));
    void lane.set(KEY, saving.promise);
    await flushMicrotasks();
    expect(held.status).toBe("pending");

    saving.resolve("saved");
    await flushMicrotasks();
    expect(held.value?.data).toBe("saved");
  });

  it("ends with the abort when an invalidation leaves nothing behind", async () => {
    const lane = createLane();
    const { loader, loads } = deafLoader();

    const held = track(readOrCreate(lane, KEY, loader));
    await flushMicrotasks();
    lane.invalidate(KEY);
    await flushMicrotasks();

    // What a loader that honors its `signal` ends in, so what a caller has to
    // expect does not depend on how the loader was written.
    expect(held.status).toBe("rejected");
    expect((held.error as Error).name).toBe("AbortError");

    // And the store loads nothing for it: nobody has read the key since.
    expect(loads).toHaveLength(1);
  });

  it("follows the re-read when an invalidation had somebody to tell", async () => {
    const lane = createLane();
    const { loader, loads } = deafLoader();

    const held = track(readOrCreate(lane, KEY, loader));
    subscribe(lane, KEY, {}, () => {
      void readOrCreate(lane, KEY, loader);
    });
    await flushMicrotasks();
    lane.invalidate(KEY);
    await flushMicrotasks();
    expect(held.status).toBe("pending");

    loads[1]?.resolve("second");
    await flushMicrotasks();
    expect(held.value?.data).toBe("second");
  });

  it("ends with the abort on a removal, and stays that way", async () => {
    const lane = createLane();
    const { loader, loads } = deafLoader();

    const held = track(readOrCreate(lane, KEY, loader));
    await flushMicrotasks();
    lane.remove(KEY);
    await flushMicrotasks();
    expect(held.status).toBe("rejected");

    loads[0]?.resolve("removed data");
    await flushMicrotasks();
    expect(held.status).toBe("rejected");
  });

  it("ends when the entry is collected mid-load", async () => {
    vi.useFakeTimers();

    const lane = createLane();
    const held = track(readOrCreate(lane, KEY, deafLoader().loader));

    subscribe(lane, KEY, { gcTime: () => 10 })();
    await vi.advanceTimersByTimeAsync(50);

    expect(held.status).toBe("rejected");
  });

  it("does not wait on a write that is itself waiting on the read", async () => {
    const lane = createLane();
    const { loader, loads } = deafLoader();

    // Reads the current value, then saves something derived from it — as one
    // promise published for the key. That displaces the read it starts from, so
    // locking the read onto its replacement would leave each waiting forever.
    const current = lane.prefetch({ key: KEY, loader });
    const saved = lane.set(
      KEY,
      current.then(({ data }) => `${data}+saved`),
    );
    await flushMicrotasks();
    loads[0]?.resolve("loaded");

    await expect(saved).resolves.toMatchObject({ data: "loaded+saved" });
  });
});

describe("the promise a write's caller holds", () => {
  it("reports that write's own outcome, whatever the key moved on to", async () => {
    const lane = createLane();
    const first = deferred<string>();
    const second = deferred<string>();

    const succeeded = track(lane.set(KEY, first.promise));
    const failed = track(lane.set(KEY, second.promise));
    const held = track(readOrCreate(lane, KEY, deafLoader().loader));
    lane.set(KEY, "authoritative");
    await flushMicrotasks();

    // Settling these with the later value would report a save as done while it
    // is still running, and swallow it if it went on to fail.
    expect(succeeded.status).toBe("pending");
    expect(failed.status).toBe("pending");

    // A reader that arrived during the save is not waiting for the save.
    expect(held.value?.data).toBe("authoritative");

    first.resolve("first");
    second.reject(new Error("save failed"));
    await flushMicrotasks();

    expect(succeeded.value?.data).toBe("first");
    expect(caughtMessage(failed.error)).toBe("save failed");
  });

  it("releases the readers on both sides of an update, and not the updater", async () => {
    const lane = createLane();
    const { loader, loads } = deafLoader();
    const updater = vi.fn((value: string) => `${value}!`);

    const before = track(readOrCreate(lane, KEY, loader));
    const updated = track(lane.update<string>(KEY, updater)!);
    const after = track(readOrCreate(lane, KEY, loader));
    await flushMicrotasks();

    lane.set(KEY, "authoritative");
    await flushMicrotasks();

    expect(before.value?.data).toBe("authoritative");
    expect(after.value?.data).toBe("authoritative");
    // The updater was asked to change what the load brings back; running it on
    // the published value would be running it for a result nobody keeps.
    expect(updater).not.toHaveBeenCalled();
    expect(updated.status).toBe("pending");

    loads[0]?.resolve("loaded");
    await flushMicrotasks();
    expect(updated.value?.data).toBe("loaded!");
    await expect(readOrCreate(lane, KEY, loader)).resolves.toMatchObject({
      data: "authoritative",
    });
  });

  it("does not release anyone when an update chains onto a load", async () => {
    const lane = createLane();
    const { loader, loads } = deafLoader();

    const held = track(readOrCreate(lane, KEY, loader));
    void lane.update<string>(KEY, (value) => `${value}!`);
    await flushMicrotasks();
    expect(held.status).toBe("pending");

    loads[0]?.resolve("loaded");
    await flushMicrotasks();
    expect(held.value?.data).toBe("loaded");
  });

  it("settles an update chained onto an external wait with the publication", async () => {
    const lane = createLane();

    void readOrCreate<string>(lane, KEY, external);
    const updated = track(lane.update<string>(KEY, (value) => `${value}!`)!);
    await flushMicrotasks();
    lane.set(KEY, "published");
    await flushMicrotasks();

    // The wait has no load behind it: the publication that ends it is what the
    // updater was waiting for.
    expect(updated.value?.data).toBe("published!");
  });
});

describe("a reader suspended on its first load", () => {
  describe.each([
    ["on its own", false],
    ["inside a transition", true],
  ])("mounted %s", (_name, transition) => {
    it("shows a value published for its key without waiting for the load", async () => {
      const lane = createLane();
      const { loader } = deafLoader();
      const app = await mount(lane, loader, transition);

      await act(async () => {
        lane.set(KEY, "published");
      });

      expect(app.container.textContent).toBe("published");
      expect(app.errors).toEqual([]);
    });

    it.each(["invalidate", "remove"] as const)(
      "starts over on %s without waiting for the load",
      async (operation) => {
        const lane = createLane();
        const { loader, loads } = deafLoader();
        const app = await mount(lane, loader, transition);
        const waiting = app.container.textContent;

        await act(async () => {
          lane[operation](KEY);
        });

        // The render React retries is the read that starts the next load; until
        // it lands the screen is the one that was already up.
        expect(loads).toHaveLength(2);
        expect(app.container.textContent).toBe(waiting);

        await act(async () => {
          loads[0]?.resolve("first");
        });
        expect(app.container.textContent).toBe(waiting);

        await act(async () => {
          loads[1]?.resolve("second");
        });
        expect(app.container.textContent).toBe("second");

        // The displaced promise was rejected to get here. That is the store's
        // way of asking for a retry, not a failure anyone should see.
        expect(app.errors).toEqual([]);
      },
    );
  });

  it("catches up inside a batch read", async () => {
    const lane = createLane();
    const { loader, loads } = deafLoader();

    const reads = [
      { key: ["a"], loader },
      { key: ["b"], loader },
    ];

    function Batch() {
      return React.use(useLanesAll(reads))
        .map((read) => read.data)
        .join("+");
    }

    const app = await render(lane, () => React.createElement(Batch));

    await act(async () => {
      lane.set(["a"], "A");
      loads[1]?.resolve("B");
    });

    expect(app.container.textContent).toBe("A+B");
  });

  it("is not stranded when its external wait is invalidated", async () => {
    const lane = createLane();
    const app = await mount(lane, external, false);

    // The wait goes with the entry's cache, so the publication that follows has
    // no wait to fill: the reader has to have moved on to a new one by then.
    await act(async () => {
      lane.invalidate(KEY);
    });
    await act(async () => {
      lane.set(KEY, "published");
    });

    expect(app.container.textContent).toBe("published");
    expect(app.errors).toEqual([]);
  });
});

type Tracked<T> = {
  status: "pending" | "fulfilled" | "rejected";
  value?: LaneRead<T>;
  error?: unknown;
};

function track<T>(promise: Promise<LaneRead<T>>): Tracked<T> {
  const tracked: Tracked<T> = { status: "pending" };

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

/** Every load pends until the test settles it, and none hears its `signal`. */
function deafLoader() {
  const loads: ReturnType<typeof deferred<string>>[] = [];
  const loader: LaneLoader<string> = () => {
    const load = deferred<string>();
    loads.push(load);

    return load.promise;
  };

  return { loader, loads };
}

async function flushMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) {
    await Promise.resolve();
  }
}

type App = {
  container: HTMLDivElement;
  /** Everything React reported, whether or not a boundary ended up showing it. */
  errors: string[];
};

class ErrorBoundary extends React.Component<
  { children?: React.ReactNode },
  { error: unknown }
> {
  state: { error: unknown } = { error: undefined };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  render() {
    return this.state.error === undefined
      ? this.props.children
      : `error: ${caughtMessage(this.state.error)}`;
  }
}

async function render(
  lane: Lane,
  children: () => React.ReactNode,
): Promise<App> {
  const container = document.createElement("div");
  document.body.append(container);

  const errors: string[] = [];
  const report = (error: unknown) => {
    errors.push(caughtMessage(error));
  };
  const root = createRoot(container, {
    onCaughtError: report,
    onRecoverableError: report,
    onUncaughtError: report,
  });
  roots.push(root);

  function Content() {
    return children();
  }

  await act(async () => {
    root.render(
      React.createElement(
        LaneProvider,
        { lane } as React.ComponentProps<typeof LaneProvider>,
        React.createElement(
          ErrorBoundary,
          null,
          React.createElement(
            React.Suspense,
            { fallback: "loading" },
            React.createElement(Content),
          ),
        ),
      ),
    );
  });

  return { container, errors };
}

/**
 * Mounts one reader into a boundary that is already up. In a transition React
 * keeps the previous screen and, instead of throwing the suspended render away,
 * replays it with its hook state when the promise settles — so a rejection is
 * read by a `use()` that has not been back to the store.
 */
async function mount(
  lane: Lane,
  loader: LaneLoader<string> | typeof external,
  transition: boolean,
): Promise<App> {
  let show!: () => void;

  function Reader() {
    const { promise } = useLane<string>({
      key: KEY,
      loader: loader as LaneLoader<string>,
    });

    return React.use(promise).data;
  }

  function Toggle() {
    const [shown, setShown] = React.useState(false);

    show = () => {
      setShown(true);
    };

    return shown ? React.createElement(Reader) : "idle";
  }

  const app = await render(lane, () => React.createElement(Toggle));

  await act(async () => {
    if (transition) {
      React.startTransition(show);
    } else {
      show();
    }
  });

  expect(app.container.textContent).toBe(transition ? "idle" : "loading");

  return app;
}

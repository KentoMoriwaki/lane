// @vitest-environment jsdom

/**
 * React's promise cache protocol (react.dev, `use` → "How to implement a
 * promise cache"): a promise carries its own settlement as `status` / `value`,
 * and `use()` reads a settled one in the render that receives it instead of
 * suspending once to learn what it holds.
 *
 * Lane writes those fields on every fulfilled promise it hands a reader. A value
 * it was handed synchronously — `set(key, value)`, a `<LaneHydration>` seed — is
 * stamped at creation; a load is stamped as it fulfills. That covers the updates
 * that cannot wait a microtask: a reveal adopting the store's promise from a
 * layout effect, a click that mounts a reader of a warmed key outside a
 * transition. There an unstamped promise commits the boundary's fallback and
 * comes back on a retry React throttles fallbacks on for 300ms.
 *
 * Nothing is written before then, or on a rejection: `"pending"` would tell React
 * to stop tracking the promise itself.
 */

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createLane, LaneProvider, useLane } from "../index";
import { hydrateMany, publishedBy } from "../hydrate";
import type { Lane, LaneHydrationSnapshots, LaneRead } from "../types";
import {
  deferred,
  readOrCreate,
  resetVitest,
  settlePromiseHandlers,
} from "./test-utils";

/**
 * The protocol's fields, read off a promise. Optional because "not stamped at
 * all" is the state most of these tests have to be able to describe.
 */
type Stamped<T> = Promise<T> & {
  status?: string;
  value?: T;
};

function stamps<T>(promise: Promise<T>): Stamped<T> {
  return promise as Stamped<T>;
}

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
  resetVitest();
});

describe("a value the store received synchronously", () => {
  it("is fulfilled the moment set returns it, with no microtask in between", () => {
    const lane = createLane();
    const promise = lane.set(["tasks"], "v1");

    // No `await` anywhere above this line.
    expect(stamps(promise).status).toBe("fulfilled");
    expect(stamps(promise).value).toEqual({
      data: "v1",
      revision: expect.any(Number),
    });
  });

  it("is fulfilled the moment a publication seeds it", () => {
    const lane = createLane();
    const snapshots: LaneHydrationSnapshots = {
      entries: [{ key: ["task", "t1"], data: "server-1" }],
    };

    hydrateMany(lane, snapshots);

    const [seeded] = publishedBy(snapshots) ?? [];

    expect(seeded).toBeDefined();
    expect(stamps(seeded as Promise<LaneRead<string>>).status).toBe("fulfilled");
    expect(stamps(seeded as Promise<LaneRead<string>>).value).toEqual({
      data: "server-1",
      revision: expect.any(Number),
    });
  });

  it("goes through the same bookkeeping the loaded path does", async () => {
    const lane = createLane({ gcTime: Infinity });

    const first = await lane.set(["tasks"], { title: "Write" });
    const second = await lane.set(["tasks"], { title: "Write" });

    // Structural sharing collapsed a deep-equal write, so the revision names
    // the same content it named before and the data is the same reference —
    // exactly what a loader returning the same shape gets.
    expect(second.data).toBe(first.data);
    expect(second.revision).toBe(first.revision);

    const third = await lane.set(["tasks"], { title: "Ship" });

    expect(third.revision).not.toBe(first.revision);
  });
});

describe("a promise that settles later", () => {
  it("carries no stamps while it loads, and is fulfilled once it lands", async () => {
    const lane = createLane();
    const load = deferred<string>();
    const loaded = readOrCreate(lane, ["tasks"], () => load.promise);

    await settlePromiseHandlers();
    expect(stamps(loaded).status).toBeUndefined();

    load.resolve("v1");
    const read = await loaded;

    expect(stamps(loaded).status).toBe("fulfilled");
    expect(stamps(loaded).value).toBe(read);
  });

  it("stamps what readers hold when set is given a promise", async () => {
    const lane = createLane();

    await lane.set(["tasks"], Promise.resolve("v1"));
    const held = readOrCreate(lane, ["tasks"], async () => "unused");
    const read = await held;

    expect(read.data).toBe("v1");
    expect(stamps(held).status).toBe("fulfilled");
    expect(stamps(held).value).toBe(read);
  });

  it("keeps the value it settled with when the load it moved past comes back", async () => {
    const lane = createLane();
    const load = deferred<string>();
    // Ignores its `signal`, so the discarded result arrives after all.
    const held = readOrCreate(lane, ["tasks"], () => load.promise);

    await settlePromiseHandlers();
    lane.set(["tasks"], "written");
    expect((await held).data).toBe("written");

    load.resolve("discarded");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(stamps(held).value?.data).toBe("written");
  });

  it("carries no stamps when it rejects", async () => {
    const lane = createLane();
    const failed = readOrCreate(lane, ["tasks"], async () => {
      throw new Error("offline");
    });

    await expect(failed).rejects.toThrow();

    expect(stamps(failed).status).toBeUndefined();
  });
});

describe("a synchronous adoption", () => {
  it("reads a set value without ever showing the fallback", async () => {
    const lane = createLane();
    // Written as a value and never handed to `use()` — the state a reveal
    // finds after a mutation landed behind a hidden tree.
    const promise = lane.set(["tasks"], "v1");

    const container = await renderAdoption(lane, promise);

    expect(container.textContent).toBe("v1");
    expect(fallbackRenders).toBe(0);
  });

  it("shows the fallback for an un-instrumented promise of the same value", async () => {
    const lane = createLane();
    // The control: a plain promise of the very same read. Everything else about
    // the render is identical, so the fallback below is the stamps and nothing
    // else.
    const plain = Promise.resolve(await lane.set(["tasks"], "v1"));

    const container = await renderAdoption(lane, plain);

    expect(container.textContent).toBe("v1");
    expect(fallbackRenders).toBeGreaterThan(0);
  });

  it("reads a settled prefetch without ever showing the fallback", async () => {
    const lane = createLane();
    const promise = lane.prefetch({
      key: ["tasks"],
      loader: async () => "warm",
    });

    await promise;

    const container = await renderAdoption(lane, promise);

    expect(container.textContent).toBe("warm");
    expect(fallbackRenders).toBe(0);
  });

  it("shows the fallback for a prefetch still loading", async () => {
    const lane = createLane();
    const load = deferred<string>();
    const promise = lane.prefetch({
      key: ["tasks"],
      loader: () => load.promise,
    });

    const container = await renderAdoption(lane, promise);

    // Nothing to show yet, so this is the presentation a new appearance gets.
    expect(fallbackRenders).toBeGreaterThan(0);

    await act(async () => {
      load.resolve("warm");
      await promise;
    });
    await vi.waitFor(() => expect(container.textContent).toBe("warm"));
  });

  it("opens a reader of a warmed key outside a transition without the fallback", async () => {
    const lane = createLane();
    const read = { key: ["tasks"], loader: vi.fn(async () => "warm") };
    let open!: () => void;

    function Reader() {
      return React.use(useLane(read).promise).data;
    }

    function App() {
      const [isOpen, setIsOpen] = React.useState(false);
      open = () => setIsOpen(true);

      return isOpen
        ? React.createElement(
            React.Suspense,
            { fallback: React.createElement(Fallback) },
            React.createElement(Reader),
          )
        : "closed";
    }

    const container = await renderIn(lane, React.createElement(App));
    await lane.prefetch(read);
    await act(async () => open());

    expect(container.textContent).toBe("warm");
    expect(fallbackRenders).toBe(0);
    expect(read.loader).toHaveBeenCalledTimes(1);
  });
});

/**
 * A tree that commits a placeholder and then adopts `promise` from a layout
 * effect — a synchronous update over already-committed content, which is what a
 * reveal does and what cannot wait for a microtask.
 */
function AdoptOnLayout({ promise }: { promise: Promise<LaneRead<string>> }) {
  const [adopted, setAdopted] = React.useState<
    Promise<LaneRead<string>> | undefined
  >(undefined);

  React.useLayoutEffect(() => {
    setAdopted(promise);
  }, [promise]);

  return React.createElement(
    "div",
    null,
    adopted ? React.use(adopted).data : "placeholder",
  );
}

function Fallback() {
  fallbackRenders += 1;

  return React.createElement("span", null, "loading");
}

function renderAdoption(
  lane: Lane,
  promise: Promise<LaneRead<string>>,
): Promise<HTMLElement> {
  return renderIn(
    lane,
    React.createElement(
      React.Suspense,
      { fallback: React.createElement(Fallback) },
      React.createElement(AdoptOnLayout, { promise }),
    ),
  );
}

async function renderIn(
  lane: Lane,
  children: React.ReactNode,
): Promise<HTMLElement> {
  const container = document.createElement("div");
  const root = createRoot(container);

  document.body.append(container);
  roots.push(root);

  await act(async () => {
    root.render(React.createElement(LaneProvider, { lane, children }));
    await settlePromiseHandlers();
  });

  return container;
}

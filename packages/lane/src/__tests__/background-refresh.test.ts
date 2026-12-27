// @vitest-environment jsdom

/**
 * A background refresh holds nothing back.
 *
 * React commits all pending transitions together, so one that suspends on a slow
 * read holds the others, whenever they started: a value confirmed beside it, or
 * the end of an async action. An `invalidate` asks for that — the
 * reader converges with the caller. A focus refetch, a poll, or an `invalidate`
 * with `background: true` does not, so the reader keeps the promise it shows and
 * starts its transition once the new one has settled.
 */

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createLane, LaneProvider, useLane, useLanesAll } from "../index";
import type { Lane } from "../types";
import { deferred, resetVitest, settlePromiseHandlers } from "./test-utils";

const BACKGROUND = { background: true } as const;

const roots: Root[] = [];

/** What each key's next loads resolve with, in order. */
let loads: Record<string, ReturnType<typeof deferred<string>>[]> = {};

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

  loads = {};
  document.body.innerHTML = "";
  resetVitest();
});

describe("a background refresh", () => {
  it("does not hold back a value set in the same event", async () => {
    const lane = seeded({ count: "10", task: "old" });
    const app = await render(lane, reader("task"), reader("count"));

    await run(() => {
      lane.set(["task"], "new");
      lane.invalidate(["count"], BACKGROUND);
    });
    expect(app.textContent).toBe("[task:new][count:10 refreshing]");

    await settle("count", "11");
    expect(app.textContent).toBe("[task:new][count:11]");
  });

  it("does not hold back a transition that starts later", async () => {
    const lane = seeded({ count: "10", task: "old" });
    let show!: (tab: string) => void;
    function Tab() {
      const [tab, setTab] = React.useState("list");
      show = (next) => React.startTransition(() => setTab(next));

      return `(${tab})`;
    }
    const app = await render(lane, reader("task"), reader("count"), h(Tab));

    await run(() => lane.invalidate(["count"], BACKGROUND));
    await run(() => lane.set(["task"], "new"));
    expect(app.textContent).toBe("[task:new][count:10 refreshing](list)");

    await run(() => show("board"));
    expect(app.textContent).toBe("[task:new][count:10 refreshing](board)");
  });

  it("does not hold back an async action running beside it", async () => {
    const lane = seeded({ count: "10" });
    const save = deferred<void>();
    const app = await render(lane, reader("count"), h(Form, { save: save.promise }));

    await run(() => app.querySelector("button")?.click());
    await run(() => lane.invalidate(["count"], BACKGROUND));
    expect(app.textContent).toBe("[count:10 refreshing](saving)");

    await run(() => save.resolve());
    expect(app.textContent).toBe("[count:10 refreshing](saved)");

    await settle("count", "11");
    expect(app.textContent).toBe("[count:11](saved)");
  });

  it("lands in every reader of the key at once", async () => {
    const lane = seeded({ count: "10" });
    const app = await render(lane, reader("count"), reader("count"));
    const frames: string[] = [];
    const observer = new MutationObserver(() => frames.push(app.textContent ?? ""));
    observer.observe(app, { characterData: true, childList: true, subtree: true });

    await run(() => lane.invalidate(["count"], BACKGROUND));
    await settle("count", "11");
    observer.disconnect();

    expect(new Set(frames)).toEqual(
      new Set([
        "[count:10 refreshing][count:10 refreshing]",
        "[count:11][count:11]",
      ]),
    );
  });

  it("gives way to a value set while it runs", async () => {
    const lane = seeded({ count: "10" });
    const app = await render(lane, reader("count"));

    await run(() => lane.invalidate(["count"], BACKGROUND));
    await run(() => lane.set(["count"], "12"));
    expect(app.textContent).toBe("[count:12]");

    // The loader ignored its `signal`.
    await settle("count", "11");
    expect(app.textContent).toBe("[count:12]");
  });

  it("does not follow the reader to another key", async () => {
    const lane = seeded({ a: "a0", b: "b0" });
    let show!: (id: string) => void;
    function Switcher() {
      const [id, setId] = React.useState("a");
      show = setId;

      return h(Reader, { id });
    }
    const app = await render(lane, h(Switcher));

    await run(() => lane.invalidate(["a"], BACKGROUND));
    await run(() => show("b"));
    expect(app.textContent).toBe("[b:b0]");

    await settle("a", "a1");
    expect(app.textContent).toBe("[b:b0]");
  });

  it("reports a failure beside the value it kept", async () => {
    const lane = seeded({ count: "10" });
    const app = await render(lane, reader("count"));

    await run(() => lane.invalidate(["count"], BACKGROUND));
    await run(() => loads.count?.shift()?.reject(new Error("offline")));

    expect(app.textContent).toBe("[count:10 offline]");
  });

  it("of one member of a batch holds back nothing either", async () => {
    const lane = seeded({ a: "a0", b: "b0", task: "old" });
    const app = await render(lane, reader("task"), h(Batch, { ids: AB }));

    await run(() => {
      lane.set(["task"], "new");
      lane.invalidate(["a"], BACKGROUND);
    });
    expect(app.textContent).toBe("[task:new]{a0,b0}");

    await settle("a", "a1");
    expect(app.textContent).toBe("[task:new]{a1,b0}");
  });

  it("of a batch gives way to a newer value of the same member", async () => {
    const lane = seeded({ a: "a0", b: "b0" });
    const app = await render(lane, h(Batch, { ids: AB }));

    await run(() => lane.invalidate(["a"], BACKGROUND));
    await run(() => lane.set(["a"], "a2"));
    await settle("a", "a1");

    expect(app.textContent).toBe("{a2,b0}");
  });

  it("of a batch on mount holds back nothing", async () => {
    vi.useFakeTimers();
    const lane = seeded({ a: "a0", b: "b0", task: "old" });
    await vi.advanceTimersByTimeAsync(1_000);
    const app = await render(
      lane,
      reader("task"),
      h(Batch, { ids: AB, refetchOnMount: true }),
    );

    await run(() => lane.set(["task"], "new"));
    expect(app.textContent).toBe("[task:new]{a0,b0}");

    await settle("a", "a1");
    await settle("b", "b1");
    expect(app.textContent).toBe("[task:new]{a1,b1}");
  });
});

const h = React.createElement;
const AB = ["a", "b"];

function load(id: string): Promise<string> {
  const next = deferred<string>();
  (loads[id] ??= []).push(next);

  return next.promise;
}

function Reader({ id }: { id: string }) {
  const { isBackgroundPending, isInvalidationPending, promise } = useLane({
    key: [id],
    loader: () => load(id),
  });
  const { data, error } = React.use(promise);

  return [
    `[${id}:${data}`,
    isBackgroundPending ? " refreshing" : "",
    isInvalidationPending ? " pending" : "",
    error ? ` ${(error as Error).message}` : "",
    "]",
  ].join("");
}

function reader(id: string) {
  return h(Reader, { id });
}

function Batch({
  ids,
  refetchOnMount = false,
}: {
  ids: string[];
  refetchOnMount?: boolean;
}) {
  const reads = React.useMemo(
    () => ids.map((id) => ({ key: [id], loader: () => load(id) })),
    [ids],
  );
  const values = React.use(
    useLanesAll(reads, { refetchOnMount, staleTime: 500 }),
  );

  return `{${values.map(({ data }) => data).join(",")}}`;
}

function Form({ save }: { save: Promise<void> }) {
  const [saved, setSaved] = React.useState(false);
  const [isPending, startTransition] = React.useTransition();

  return h(
    React.Fragment,
    null,
    h("button", {
      onClick: () =>
        startTransition(async () => {
          await save;
          startTransition(() => setSaved(true));
        }),
    }),
    isPending ? "(saving)" : saved ? "(saved)" : "(idle)",
  );
}

function seeded(values: Record<string, string>): Lane {
  const lane = createLane();

  for (const [id, value] of Object.entries(values)) {
    lane.set([id], value);
  }

  return lane;
}

async function render(
  lane: Lane,
  ...children: React.ReactNode[]
): Promise<HTMLElement> {
  const container = document.createElement("div");
  const root = createRoot(container);

  document.body.append(container);
  roots.push(root);
  await run(() =>
    root.render(
      h(LaneProvider, {
        children: h(React.Suspense, { fallback: "loading" }, ...children),
        lane,
      }),
    ),
  );

  return container;
}

async function run(action: () => void): Promise<void> {
  await act(async () => {
    action();
    await settlePromiseHandlers();
  });
}

/** Resolve the key's oldest load that is still out. */
async function settle(id: string, value: string): Promise<void> {
  const next = loads[id]?.shift();

  if (!next) {
    throw new Error(`nothing is loading ${id}`);
  }

  await run(() => next.resolve(value));
}

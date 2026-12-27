// @vitest-environment jsdom
import {
  createElement as h,
  Activity,
  startTransition,
  Suspense,
  use,
  useLayoutEffect,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, LaneProvider, useLane, useLanesAll } from "@lane";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const vis = (n: any): string =>
  n.nodeType === 3 ? n.data : n.style?.display === "none" ? "" : [...n.childNodes].map(vis).join("");
function mount(lane: any, node: any) {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const frames: string[] = [];
  const snap = () => {
    const t = vis(el);
    if (frames.at(-1) !== t) frames.push(t);
  };
  new MutationObserver(snap).observe(el, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
  });
  root.render(h(LaneProvider, { lane } as any, node));
  return {
    el,
    frames,
    done() {
      root.unmount();
      el.remove();
    },
  };
}
const K = ({ k, id = k, ms = 200, next = "2" }: any) => {
  const r: any = useLane({
    key: [k],
    loader: async () => {
      await tick(ms);
      return k + next;
    },
  });
  const v = (use(r.promise) as any).data;
  return h("span", null, `${id}=${v}${r.isInvalidationPending ? "*" : ""} `);
};

for (const trans of [false, true])
  it(`key switch ${trans}`, async () => {
    const lane = createLane();
    lane.set(["a"], "a1");
    let go!: any;
    function App() {
      const [k, s] = useState("a");
      go = s;
      return h(Suspense, { fallback: "…" }, h(K, { k, id: "R" }));
    }
    const m = mount(lane, h(App));
    await tick(50);
    m.frames.length = 0;
    trans ? startTransition(() => go("b")) : go("b");
    await tick(500);
    go("a");
    await tick(100);
    console.log(`RESULT key switch a->b->a ${trans ? "transition" : "urgent"}: ${m.frames.join(" -> ")}`);
    m.done();
  });

it("activity", async () => {
  const lane = createLane();
  lane.set(["k"], "k1");
  let show!: any;
  function App() {
    const [v, s] = useState(true);
    show = s;
    return h(
      Activity,
      { mode: v ? "visible" : "hidden" } as any,
      h(Suspense, { fallback: "…" }, h(K, { k: "k" })),
    );
  }
  const m = mount(lane, h(App));
  await tick(50);
  show(false);
  await tick(50);
  lane.set(["k"], "k9");
  await tick(50);
  m.frames.length = 0;
  show(true);
  await tick(300);
  console.log(`RESULT activity: set while hidden, reveal: ${m.frames.join(" -> ")}`);
  show(false);
  await tick(50);
  lane.invalidate(["k"]);
  await tick(50);
  m.frames.length = 0;
  show(true);
  await tick(500);
  console.log(`RESULT activity: invalidate while hidden, reveal: ${m.frames.join(" -> ")}`);
  m.done();
});

it("late reader pending flag", async () => {
  const lane = createLane();
  lane.set(["k"], "k1");
  let open!: any;
  function App() {
    const [o, s] = useState(false);
    open = s;
    return h(
      "div",
      null,
      h(Suspense, { fallback: "…" }, h(K, { k: "k", id: "A" })),
      o && h(Suspense, { fallback: "…" }, h(K, { k: "k", id: "C" })),
    );
  }
  const m = mount(lane, h(App));
  await tick(50);
  m.frames.length = 0;
  lane.invalidate(["k"]);
  await tick(50);
  open(true);
  await tick(500);
  console.log(`RESULT late reader (* = isInvalidationPending): ${m.frames.join(" -> ")}`);
  m.done();
});

it("remove", async () => {
  const lane = createLane();
  lane.set(["k"], "k1");
  const m = mount(lane, h(Suspense, { fallback: "…" }, h(K, { k: "k" })));
  await tick(50);
  m.frames.length = 0;
  lane.remove(["k"]);
  await tick(500);
  console.log(`RESULT remove: ${m.frames.join(" -> ")}`);
  m.done();
});

it("lanesAll", async () => {
  const lane = createLane();
  lane.set(["a"], "a1");
  lane.set(["b"], "b1");
  lane.set(["s"], "s1");
  const spec = (k: string, ms = 1) => ({
    key: [k],
    loader: async () => {
      await tick(ms);
      return k + "2";
    },
  });
  const SPECS = [spec("a"), spec("b")];
  const All = ({ id }: any) => {
    const v: any = use(useLanesAll(SPECS as any));
    return `${id}=${v.map((x: any) => x.data ?? x).join("+")} `;
  };
  let open!: any;
  function App() {
    const [o, s] = useState(false);
    open = s;
    return h(
      "div",
      null,
      h(Suspense, { fallback: "…" }, h(K, { k: "a", id: "A" })),
      h(Suspense, { fallback: "…" }, h(K, { k: "s", ms: 1500 })),
      o && h(Suspense, { fallback: "…" }, h(All, { id: "All" })),
    );
  }
  const m = mount(lane, h(App));
  await tick(50);
  m.frames.length = 0;
  startTransition(() => {
    lane.set(["a"], "a9");
    lane.invalidate(["s"]);
  });
  await tick(50);
  open(true);
  await tick(2200);
  console.log(`RESULT useLanesAll mounted during transition: ${m.frames.join(" -> ")}`);
  m.done();
});

it("refetch interrupted by newer set", async () => {
  const lane = createLane();
  lane.set(["k"], "k1");
  const m = mount(lane, h(Suspense, { fallback: "…" }, h(K, { k: "k", ms: 300 })));
  await tick(50);
  m.frames.length = 0;
  lane.invalidate(["k"]);
  await tick(50);
  lane.set(["k"], "k9");
  await tick(600);
  console.log(`RESULT set during refetch: ${m.frames.join(" -> ")}`);
  m.done();
});

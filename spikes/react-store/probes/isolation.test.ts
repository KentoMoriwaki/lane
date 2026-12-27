// @vitest-environment jsdom
import {
  cache,
  createElement as h,
  memo,
  startTransition,
  Suspense,
  use,
  useLayoutEffect,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, LaneProvider, useLane } from "@lane";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const S = (c: any, key?: string) => h(Suspense, { fallback: "…", key }, c);
const world = async (name: string, go: (x: any) => void, opt: { load?: () => Promise<string> } = {}) => {
  let n = 0;
  const lane = createLane();
  lane.set(["k"], "v1");
  lane.set(["slow"], "s1");
  const x: any = { lane };
  const commits: string[] = [];
  const load =
    opt.load ??
    (async () => {
      const v = `v${++n + 1}`;
      await tick(200);
      return v;
    });
  const K = ({ id }: any) => {
    const v = use(useLane({ key: ["k"], loader: load }).promise).data;
    useLayoutEffect(() => {
      commits.push(`${id}=${v}`);
    });
    return `${id}=${v} `;
  };
  const Slow = () =>
    use(
      useLane({
        key: ["slow"],
        loader: async () => {
          await tick(600);
          return "s2";
        },
      }).promise,
    ).data as any;
  const Slot = ({ id }: any) => {
    const [on, s] = useState(false);
    x["show" + id] = () => s(true);
    return on ? S(h(K, { id })) : null;
  };
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  root.render(
    h(
      LaneProvider,
      { lane } as any,
      S(h(K, { id: "A" }), "a"),
      S(h(Slow), "s"),
      h(Slot, { id: "C", key: "c" }),
    ),
  );
  await tick(100);
  const vis = (n: any): string =>
    n.nodeType === 3 ? n.data : n.style?.display === "none" ? "" : [...n.childNodes].map(vis).join("");
  const frames: string[] = [];
  const snap = () => {
    const t = vis(el);
    if (frames.at(-1) !== t) frames.push(t);
  };
  snap();
  new MutationObserver(snap).observe(el, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
  });
  commits.length = 0;
  go(x);
  await tick(1500);
  console.log(`RESULT ${name}\n   frames : ${frames.join("  ->  ")}\n   effects: ${commits.join(", ")}`);
  root.unmount();
  el.remove();
};
it("isolation", async () => {
  await world("1 transition(set k + slow refetch), C mounts urgently", (x) => {
    startTransition(() => {
      x.lane.set(["k"], "v2");
      x.lane.invalidate(["slow"]);
    });
    setTimeout(x.showC, 50);
  });
  await world("2 invalidate k, C mounts urgently during the refetch", (x) => {
    x.lane.invalidate(["k"]);
    setTimeout(x.showC, 50);
  });
  await world("3 C mounts inside the same transition as the set", (x) =>
    startTransition(() => {
      x.lane.set(["k"], "v2");
      x.showC();
    }),
  );
});
it("cache() as the branch", async () => {
  const work = cache(() => ({ k: "v1" as string }));
  let showC!: () => void;
  const gate = new Promise<void>((r) => setTimeout(r, 600));
  let nav!: () => void;
  const Slot = memo(() => {
    const [on, s] = useState(false);
    showC = () => s(true);
    return on ? (`C=${work().k} ` as any) : null;
  });
  const Block = memo(() => {
    const [on, s] = useState(false);
    nav = () => s(true);
    if (on) use(gate);
    return on ? (`T=${work().k} ` as any) : "T=v1 ";
  });
  const el = document.createElement("div");
  const root = createRoot(el);
  root.render([h(Suspense, { key: 1, fallback: "…" }, h(Block)), h(Slot, { key: 2 })]);
  await tick(50);
  startTransition(() => {
    work().k = "v2";
    nav();
  });
  await tick(100);
  showC();
  await tick(50);
  const during = el.textContent;
  await tick(800);
  console.log(`RESULT cache() branch: during pending transition "${during}" / after "${el.textContent}"`);
  root.unmount();
});

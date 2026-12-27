// @vitest-environment jsdom
// Activity の中身は固定の要素。reveal では親から再レンダーされない（= 古い state がそのまま出てくる形）
import { createElement as h, Activity, startTransition, Suspense, use, useState } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, LaneProvider, useLane } from "@lane";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const vis = (n: any): string =>
  n.nodeType === 3 ? n.data : n.style?.display === "none" ? "" : [...n.childNodes].map(vis).join("");
const cases: [string, (l: any) => void, number][] = [
  ["set", (l) => l.set(["k"], "v2"), 100],
  ["set, reveal in same tick", (l) => l.set(["k"], "v2"), 0],
  ["invalidate", (l) => l.invalidate(["k"]), 100],
  ["remove", (l) => l.remove(["k"]), 100],
  ["gc then nothing", () => {}, 300],
];
for (const [name, op, wait] of cases)
  for (const trans of [false, true])
    it(`${name} ${trans}`, async () => {
      const lane = createLane();
      lane.set(["k"], "v1");
      let loads = 0,
        renders = 0,
        show!: any;
      const gc = name.startsWith("gc") ? { gcTime: 50 } : {};
      const K = () => {
        renders++;
        return h(
          "span",
          null,
          `k=${
            (
              use(
                useLane({
                  key: ["k"],
                  loader: async () => {
                    loads++;
                    await tick(100);
                    return "v2";
                  },
                  ...gc,
                }).promise,
              ) as any
            ).data
          }`,
        );
      };
      const fixed = h(Suspense, { fallback: "…" }, h(K));
      function App() {
        const [v, s] = useState(true);
        show = s;
        return h(Activity, { mode: v ? "visible" : "hidden" } as any, fixed);
      }
      const el = document.createElement("div");
      document.body.append(el);
      const root = createRoot(el);
      root.render(h(LaneProvider, { lane } as any, h(App)));
      await tick(50);
      show(false);
      await tick(50);
      renders = 0;
      op(lane);
      if (wait) await tick(wait);
      const hiddenRenders = renders,
        hiddenLoads = loads;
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
      trans ? startTransition(() => show(true)) : show(true);
      await tick(700);
      console.log(
        `RESULT ${name.padEnd(25)} ${trans ? "transition" : "urgent    "} | hidden: renders=${hiddenRenders} loads=${hiddenLoads} | reveal: ${frames.join(" -> ")} | loads=${loads}`,
      );
      root.unmount();
      el.remove();
    });

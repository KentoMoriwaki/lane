// @vitest-environment jsdom
// 1 つの transition で「書き込み + 遷移」。前の画面 A と次の画面 C は同じキーを読む
import { createElement as h, startTransition, Suspense, use, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, LaneProvider, useLane } from "@lane";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
for (const [name, write] of [
  ["set + navigate", (l: any) => l.set(["k"], "v2")],
  ["invalidate + navigate", (l: any) => l.invalidate(["k"])],
] as const)
  for (const shape of ["same boundary", "own boundary per page"])
    it(`${name} / ${shape}`, async () => {
      const lane = createLane();
      lane.set(["k"], "v1");
      let go!: (p: string) => void;
      const eff: string[] = [];
      const K = ({ id }: any) => {
        const v = use(
          useLane({
            key: ["k"],
            loader: async () => {
              await tick(200);
              return "v2";
            },
          }).promise,
        ).data;
        useLayoutEffect(() => {
          eff.push(`${id}=${v}`);
        });
        return `${id}=${v}`;
      };
      function App() {
        const [p, s] = useState("A");
        go = s;
        return h(
          Suspense,
          { fallback: "…", key: shape === "same boundary" ? "x" : p },
          h(K, { id: p, key: p }),
        );
      }
      const el = document.createElement("div");
      document.body.append(el);
      const root = createRoot(el);
      root.render(h(LaneProvider, { lane } as any, h(App)));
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
      eff.length = 0;
      startTransition(() => {
        write(lane);
        go("C");
      });
      await tick(1000);
      console.log(`RESULT ${name} / ${shape}: ${frames.join(" -> ")}   (effects ${eff.join(", ")})`);
      root.unmount();
      el.remove();
    });

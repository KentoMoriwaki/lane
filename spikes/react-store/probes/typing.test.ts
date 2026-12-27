// @vitest-environment jsdom
// transition(set k + 遅い再取得) の最中に、k の読み手 A が入力などで urgent に再描画され、その後 C が開く
import { createElement as h, startTransition, Suspense, use, useState } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, LaneProvider, useLane } from "@lane";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
for (const n of [0, 1, 3])
  for (const op of ["set", "invalidate"])
    it(`typing ${op} ${n}`, async () => {
      const lane = createLane();
      lane.set(["k"], "v1");
      lane.set(["s"], "s1");
      let type!: any, open!: any;
      let loads = 0;
      const K = ({ id, k = "k", ms = 1500 }: any) => {
        const [t, s] = useState(0);
        if (id === "A") type = s;
        const v: any = use(
          useLane({
            key: [k],
            loader: async () => {
              loads++;
              await tick(ms);
              return k === "k" ? "v2" : "s2";
            },
          }).promise,
        ).data;
        return h("span", null, `${id}=${v}${id === "A" ? `/${t}` : ""} `);
      };
      function App() {
        const [o, s] = useState(false);
        open = s;
        return h(
          "div",
          null,
          h(Suspense, { fallback: "…" }, h(K, { id: "A" })),
          h(Suspense, { fallback: "…" }, h(K, { id: "S", k: "s" })),
          o && h(Suspense, { fallback: "…" }, h(K, { id: "C" })),
        );
      }
      const el = document.createElement("div");
      document.body.append(el);
      const root = createRoot(el);
      root.render(h(LaneProvider, { lane } as any, h(App)));
      await tick(100);
      loads = 0;
      if (op === "set")
        startTransition(() => {
          lane.set(["k"], "v2");
          lane.invalidate(["s"]);
        });
      else lane.invalidate(["k"]);
      await tick(50);
      for (let i = 1; i <= n; i++) {
        type(i);
        await tick(30);
      }
      open(true);
      await tick(500);
      const mid = el.textContent;
      await tick(1800);
      console.log(
        `RESULT ${op}, typed ${n}x, then C opens: "${mid}" finally "${el.textContent}" loads=${loads}`,
      );
      root.unmount();
      el.remove();
    });

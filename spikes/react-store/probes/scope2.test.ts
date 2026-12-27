// @vitest-environment jsdom
import { cache, createElement as h, memo, startTransition, Suspense, use, useState } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, LaneProvider, useLane } from "@lane";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const S = (c: any, key?: string) => h(Suspense, { fallback: "… ", key }, c);
for (const engine of ["cache()", "lane"])
  for (const how of ["urgent", "transition"])
    for (const where of [
      "parent re-renders both",
      "own state, after the first",
      "own state, before the first",
    ])
      it(`${engine} ${how} ${where}`, async () => {
        let n = 0;
        const load = async () => {
          const me = ++n;
          await tick(600);
          return `#${me} `;
        };
        const f = cache((_: string) => load());
        const lane = createLane();
        const Leaf =
          engine === "lane"
            ? () => use(useLane({ key: ["u"], loader: load }).promise).data
            : () => use(f("u")) as any;
        let set!: (b: boolean) => void;
        const First = memo(() => S(h(Leaf)));
        function Panel() {
          const [on, s] = useState(false);
          set = s;
          return on ? S(h(Leaf)) : null;
        }
        function Both() {
          const [on, s] = useState(false);
          set = s;
          return [S(h(Leaf), "1"), on ? S(h(Leaf), "2") : null];
        }
        const tree = where.startsWith("parent")
          ? h(Both)
          : where.includes("after")
            ? [h(First, { key: 1 }), h(Panel, { key: 2 })]
            : [h(Panel, { key: 2 }), h(First, { key: 1 })];
        const el = document.createElement("div");
        const root = createRoot(el);
        root.render(h(LaneProvider, { lane } as any, tree));
        await tick(100);
        how === "urgent" ? set(true) : startTransition(() => set(true));
        await tick(1700);
        console.log(
          `RESULT ${engine.padEnd(8)} ${how.padEnd(10)} ${where.padEnd(29)} fetches=${n} html=${JSON.stringify(el.textContent)}`,
        );
        root.unmount();
      });

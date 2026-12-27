// @vitest-environment jsdom
// store には version だけ。読み込みは (key, version) で引く。どこに結果を置くかを 3 通り + 比較用に `@lane`（LANE で選ぶ）
import * as React from "react";
import { createElement as h, Activity, startTransition, Suspense, use, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, LaneProvider, useLane } from "@lane";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const vis = (n: any): string =>
  n.nodeType === 3 ? n.data : n.style?.display === "none" ? "" : [...n.childNodes].map(vis).join("");
type Kit = { useRead(): any; invalidate(): void; loads(): number; wrap(n: any): any };
const versioned = (kind: "cache" | "cache+memo" | "map") => (): Kit => {
  let loads = 0;
  const store = (React as any).unstable_createStore(1);
  let latest = 1;
  const run = async (v: number) => {
    loads++;
    await tick(200);
    return `v${v}`;
  };
  const cached = React.cache((v: number) => run(v));
  const map = new Map<number, any>();
  const read =
    kind === "map"
      ? (v: number) => {
          if (!map.has(v)) map.set(v, run(v));
          return map.get(v);
        }
      : cached;
  return {
    useRead() {
      const v = use(store) as number;
      const p = kind === "cache+memo" ? useMemo(() => read(v), [v]) : read(v);
      return use(p);
    },
    invalidate() {
      store.set(++latest);
    },
    loads: () => loads,
    wrap: (n) => n,
  };
};
const viaLane = (): Kit => {
  const lane = createLane();
  let loads = 0;
  return {
    useRead: () =>
      (
        use(
          useLane({
            key: ["k"],
            loader: async () => {
              const v = ++loads;
              await tick(200);
              return `v${v}`;
            },
          }).promise,
        ) as any
      ).data,
    invalidate: () => lane.invalidate(["k"]),
    loads: () => loads,
    wrap: (n) => h(LaneProvider, { lane } as any, n),
  };
};
const kits: [string, () => Kit][] = [
  ["version + cache()", versioned("cache")],
  ["version + cache() + useMemo", versioned("cache+memo")],
  ["version + Map", versioned("map")],
  [`lane: ${process.env.LANE ?? "released"}`, viaLane],
];
for (const [name, make] of kits) {
  const setup = () => {
    const kit = make();
    let ui: any = {};
    const K = ({ id }: any) => {
      const [t, s] = useState(0);
      if (id === "A") ui.type = s;
      return h("span", null, `${id}=${kit.useRead()}${t ? `/${t}` : ""} `);
    };
    const B = (id: string) => h(Suspense, { fallback: "… ", key: id }, h(K, { id }));
    return { kit, ui, B };
  };
  const run = async (
    label: string,
    App: any,
    kit: Kit,
    steps: (frames: string[]) => Promise<string | void>,
  ) => {
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    const frames: string[] = [];
    const snap = () => {
      const t = vis(el).trim();
      if (frames.at(-1) !== t) frames.push(t);
    };
    new MutationObserver(snap).observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
    root.render(kit.wrap(h(App)));
    await tick(600);
    const extra = await steps(frames);
    console.log(
      `RESULT ${name.padEnd(28)}| ${label.padEnd(30)}| loads=${kit.loads()} | ${frames.join(" -> ")}${extra ? ` | ${extra}` : ""}`,
    );
    root.unmount();
    el.remove();
  };
  const page = (ui: any, body: (s: any) => any) => () => {
    const [s, set] = useState<any>({});
    ui.set = set;
    return h("div", null, body(s));
  };
  it(`${name} mount`, async () => {
    const { kit, ui, B } = setup();
    await run(
      "two readers mount",
      page(ui, () => [B("A"), B("C")]),
      kit,
      async () => {},
    );
  });
  it(`${name} type`, async () => {
    const { kit, ui, B } = setup();
    await run(
      "re-render after commit",
      page(ui, () => [B("A")]),
      kit,
      async (f) => {
        f.length = 0;
        ui.type(1);
        await tick(700);
      },
    );
  });
  it(`${name} late`, async () => {
    const { kit, ui, B } = setup();
    await run(
      "new reader after commit",
      page(ui, (s) => [B("A"), s.c && B("C")]),
      kit,
      async (f) => {
        f.length = 0;
        ui.set({ c: 1 });
        await tick(700);
      },
    );
  });
  it(`${name} inv`, async () => {
    const { kit, ui, B } = setup();
    await run(
      "invalidate, C opens meanwhile",
      page(ui, (s) => [B("A"), s.c && B("C")]),
      kit,
      async (f) => {
        f.length = 0;
        startTransition(() => kit.invalidate());
        await tick(50);
        ui.set({ c: 1 });
        await tick(900);
      },
    );
  });
  it(`${name} nav`, async () => {
    const { kit, ui, B } = setup();
    await run(
      "invalidate + navigate",
      page(ui, (s) => [s.c ? B("C") : B("A")]),
      kit,
      async (f) => {
        f.length = 0;
        startTransition(() => {
          kit.invalidate();
          ui.set({ c: 1 });
        });
        await tick(900);
      },
    );
  });
  it(`${name} back`, async () => {
    const { kit, ui, B } = setup();
    await run(
      "leave and come back",
      page(ui, (s) => [!s.c && B("A")]),
      kit,
      async (f) => {
        f.length = 0;
        ui.set({ c: 1 });
        await tick(50);
        ui.set({});
        await tick(700);
      },
    );
  });
  it(`${name} hidden`, async () => {
    const { kit, ui, B } = setup();
    const fixed = B("A");
    await run(
      "invalidate while hidden",
      page(ui, (s) => [h(Activity, { key: "x", mode: s.c ? "hidden" : "visible" } as any, fixed)]),
      kit,
      async (f) => {
        ui.set({ c: 1 });
        await tick(50);
        const before = kit.loads();
        f.length = 0;
        kit.invalidate();
        await tick(500);
        const hid = kit.loads() - before;
        ui.set({});
        await tick(700);
        return `loads while hidden=${hid}`;
      },
    );
  });
}

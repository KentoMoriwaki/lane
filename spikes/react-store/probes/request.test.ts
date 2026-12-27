// @vitest-environment jsdom
// 推奨案（request-store.ts）と、`@lane`（LANE で選ぶ）を同じ場面で比べる
import { Activity, createElement as h, startTransition, Suspense, use, useState } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, LaneProvider, useLane } from "@lane";
import { createRequestLane } from "../request-store";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const visible = (n: any): string =>
  n.nodeType === 3 ? n.data : n.style?.display === "none" ? "" : [...n.childNodes].map(visible).join("");

type Kit = {
  useRead(key: string): string;
  invalidate(key: string): void;
  set(key: string, value: string): void;
  remove(key: string): void;
  wrap(node: any): any;
  log: string[];
};
let t0 = 0;
const now = () => Math.round(performance.now() - t0);
const wait = (key: string) => tick(key === "slow" ? 800 : 200);

const viaRequest = (eager: boolean) => (): Kit => {
  const log: string[] = [];
  const lane = createRequestLane(
    async ({ key, version }) => {
      log.push(`${key}${version}@${now()}`);
      await wait(key);
      return `${key}${version}`;
    },
    { eager },
  );
  return { ...lane, log, useRead: (key) => use(lane.useRead(key)), wrap: (node) => node };
};

const viaLane = (): Kit => {
  const lane = createLane();
  const log: string[] = [];
  const versions: Record<string, number> = {};
  const load = (key: string) => async () => {
    const version = (versions[key] = (versions[key] ?? 0) + 1);
    log.push(`${key}${version}@${now()}`);
    await wait(key);
    return `${key}${version}`;
  };
  return {
    log,
    useRead: (key) => (use(useLane({ key: [key], loader: load(key) }).promise) as any).data,
    invalidate: (key) => lane.invalidate([key]),
    set: (key, value) => void lane.set([key], value),
    remove: (key) => lane.remove([key]),
    wrap: (node) => h(LaneProvider, { lane } as any, node),
  };
};

const kits: [string, () => Kit][] = [
  ["request", viaRequest(true)],
  ["request (eager: false)", viaRequest(false)],
  [`lane: ${process.env.LANE ?? "released"}`, viaLane],
];

for (const [name, make] of kits) {
  const scenario = (
    label: string,
    body: (box: (id: string, key?: string, child?: any) => any, state: any) => any,
    steps: (kit: Kit, setState: (s: any) => void) => Promise<string | void>,
  ) =>
    it(`${name} / ${label}`, async () => {
      const kit = make();
      let setState!: (s: any) => void;
      const Reader = ({ id, k = "k", children }: any) =>
        h("span", null, `${id}=${kit.useRead(k)} `, children);
      const cache: Record<string, any> = {}; // 要素を固定し、親からの再レンダーを止める
      const box = (id: string, k?: string, child?: any) =>
        (cache[id] ??= h(
          Suspense,
          { fallback: "… ", key: id },
          h(Reader, { id, k }, child ? h(Reader, child) : null),
        ));
      const App = () => {
        const [state, set] = useState<any>({});
        setState = set;
        return h("div", null, body(box, state));
      };

      const el = document.createElement("div");
      document.body.append(el);
      const root = createRoot(el);
      const frames: string[] = [];
      new MutationObserver(() => {
        const text = visible(el).trim();
        if (frames.at(-1) !== text) frames.push(text);
      }).observe(el, { attributes: true, characterData: true, childList: true, subtree: true });

      root.render(kit.wrap(h(App)));
      await tick(1300);
      frames.length = 0;
      kit.log.length = 0;
      t0 = performance.now();
      const extra = await steps(kit, setState);
      console.log(
        `RESULT ${name.padEnd(23)}| ${label.padEnd(30)}| loads=[${kit.log.join(" ")}] | ${frames.join(" -> ")}${extra ? ` | ${extra}` : ""}`,
      );
      root.unmount();
      el.remove();
    });

  const pageOrNext = (box: any, s: any) => [s.next ? box("C") : box("A")];
  const hideable = (box: any, s: any) => [
    h(Activity, { key: "x", mode: s.hidden ? "hidden" : "visible" } as any, box("A")),
  ];
  const whileHidden = (op: (kit: Kit) => void) => async (kit: Kit, setState: any) => {
    setState({ hidden: true });
    await tick(50);
    op(kit);
    await tick(500);
    const loads = kit.log.length;
    setState({});
    await tick(900);
    return `loads while hidden=${loads}`;
  };

  scenario(
    "set + slow refetch, C opens",
    (box, s) => [box("A"), box("S", "slow"), s.open && box("C")],
    async (kit, setState) => {
      startTransition(() => {
        kit.set("k", "k*");
        kit.invalidate("slow");
      });
      await tick(50);
      setState({ open: true });
      await tick(1500);
    },
  );
  scenario(
    "invalidate, C opens",
    (box, s) => [box("A"), s.open && box("C")],
    async (kit, setState) => {
      startTransition(() => kit.invalidate("k"));
      await tick(50);
      setState({ open: true });
      await tick(900);
    },
  );
  scenario("set + navigate", pageOrNext, async (kit, setState) => {
    startTransition(() => {
      kit.set("k", "k*");
      setState({ next: true });
    });
    await tick(900);
  });
  scenario("invalidate + navigate", pageOrNext, async (kit, setState) => {
    startTransition(() => {
      kit.invalidate("k");
      setState({ next: true });
    });
    await tick(900);
  });
  scenario(
    "remove while visible",
    (box) => [box("A")],
    async (kit) => {
      kit.remove("k");
      await tick(900);
    },
  );
  scenario(
    "parent p + child q, invalidate",
    (box) => [box("P", "p", { id: "Q", k: "q" })],
    async (kit) => {
      startTransition(() => {
        kit.invalidate("p");
        kit.invalidate("q");
      });
      await tick(1200);
    },
  );
  scenario(
    "set while hidden",
    hideable,
    whileHidden((kit) => kit.set("k", "k*")),
  );
  scenario(
    "invalidate while hidden",
    hideable,
    whileHidden((kit) => kit.invalidate("k")),
  );
  scenario(
    "remove while hidden",
    hideable,
    whileHidden((kit) => kit.remove("k")),
  );
}

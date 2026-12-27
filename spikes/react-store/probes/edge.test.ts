// @vitest-environment jsdom
// 既存テストでは見えないところ。LANE=main と LANE=request を比べる
import { Activity, Component, createElement as h, startTransition, Suspense, use, useState } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, external, LaneHydration, LaneProvider, useInfiniteLane, useLane } from "@lane";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const node = (id: string) => (globalThis as any).process.getBuiltinModule(id);
node("node:v8").setFlagsFromString("--expose-gc");
const gc = node("node:vm").runInNewContext("gc") as () => void;
const name = process.env.LANE ?? "released";
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const visible = (n: any): string =>
  n.nodeType === 3
    ? n.data
    : n.nodeType !== 1 || n.style?.display === "none"
      ? ""
      : [...n.childNodes].map(visible).join("");
const report = (label: string, text: string) =>
  console.log(`RESULT ${name.padEnd(8)}| ${label.padEnd(38)}| ${text}`);
const watch = (el: Element) => {
  const frames: string[] = [];
  new MutationObserver(() => {
    const text = visible(el).trim();
    if (frames.at(-1) !== text) frames.push(text);
  }).observe(el, { attributes: true, characterData: true, childList: true, subtree: true });
  return frames;
};
const mount = (lane: any, node: any, props: any = {}) => {
  const el = document.createElement("div");
  document.body.append(el);
  const frames = watch(el);
  const root = createRoot(el, { onCaughtError() {} } as any);
  root.render(h(LaneProvider, { lane, ...props } as any, node));
  return { el, frames, root, done: () => (root.unmount(), el.remove()) };
};
const box = (child: any, key?: string) => h(Suspense, { fallback: "…", key }, child);
class Catch extends Component<any, any> {
  state = { error: undefined as any };
  static getDerivedStateFromError = (error: any) => ({ error });
  render() {
    this.props.expose?.(() => this.setState({ error: undefined }));
    return this.state.error
      ? `!${this.state.error.cause?.message ?? this.state.error.name}`
      : this.props.children;
  }
}

// ---- SSR と hydration
for (const kind of ["external", "client loader"]) {
  for (const writeEarly of [false, true]) {
    it(`ssr ${kind} ${writeEarly}`, async () => {
      const { renderToReadableStream } = await import("react-dom/server");
      let loads = 0;
      const snapshots = { entries: [{ key: ["k"], data: "server" }] };
      const loader = kind === "external" ? external : async () => (loads++, await tick(20), "server");
      const Reader = () => h("span", null, (use(useLane({ key: ["k"], loader } as any).promise) as any).data);
      const app = (lane: any) => {
        const body = kind === "external" ? h(LaneHydration, { snapshots } as any, h(Reader)) : h(Reader);
        return h(LaneProvider, { lane } as any, box(body));
      };
      const stream = await renderToReadableStream(app(createLane()));
      await stream.allReady;
      const html = await new Response(stream as any).text();
      const el = document.createElement("div");
      document.body.append(el);
      el.innerHTML = html;
      const serverText = visible(el);
      const serverLoads = loads;
      loads = 0;
      const frames = watch(el);
      const errors: string[] = [];
      const lane = createLane();
      const root = hydrateRoot(el, app(lane), {
        onRecoverableError: (e: any) => errors.push(e.message.slice(0, 60)),
      });
      if (writeEarly) lane.set(["k"], "written");
      await tick(500);
      const settled = visible(el);
      lane.set(["k"], "later");
      await tick(100);
      report(
        `SSR ${kind}${writeEarly ? ", set before hydration" : ""}`,
        `html="${serverText}" loads server=${serverLoads} client=${loads} | ${frames.join(" -> ")} | hydrated="${settled}" after set="${visible(el)}" errors=[${errors}]`,
      );
      root.unmount();
      el.remove();
    });
  }
}

// ---- hydration の途中で値が変わる: A は hydration 済み、B の境界はまだサーバーの HTML
it("partial hydration", async () => {
  const { renderToReadableStream } = await import("react-dom/server");
  const snapshots = { entries: [{ key: ["k"], data: "server" }] };
  const ready = tick(200);
  const Reader = ({ id }: any) =>
    h("span", null, `${id}=${(use(useLane({ key: ["k"], loader: external } as any).promise) as any).data} `);
  const Slow = ({ wait }: any) => (wait && use(wait), null);
  const app = (lane: any, wait?: any) =>
    h(
      LaneProvider,
      { lane } as any,
      box(
        h(LaneHydration, { snapshots } as any, [
          box(h(Reader, { id: "A" }), "a"),
          box([h(Slow, { wait, key: 1 }), h(Reader, { id: "B", key: 2 })], "b"),
        ]),
      ),
    );
  const stream = await renderToReadableStream(app(createLane()));
  await stream.allReady;
  const el = document.createElement("div");
  document.body.append(el);
  el.innerHTML = await new Response(stream as any).text();
  const frames = watch(el);
  const errors: string[] = [];
  const lane = createLane();
  const root = hydrateRoot(el, app(lane, ready), {
    onRecoverableError: (e: any) => errors.push(e.message.slice(0, 40)),
  });
  await tick(100);
  lane.set(["k"], "new");
  await tick(600);
  report("hydration: set before B hydrates", `${frames.join(" -> ")} errors=[${errors}]`);
  root.unmount();
  el.remove();
});

// ---- メモリ: 何度も書き換えたとき、古い値が残るか。クラスにするのは構造共有のコピーを避けるため
class Big {
  constructor(readonly id: number) {}
}
for (const kind of ["client", "external"]) {
  it(`memory ${kind}`, async () => {
    const lane = createLane();
    const refs: WeakRef<object>[] = [];
    const value = (id: number) => {
      const data = new Big(id);
      refs.push(new WeakRef(data));
      return data;
    };
    const Reader = () => {
      const loader = kind === "external" ? external : async () => value(0);
      return h("span", null, (use(useLane({ key: ["k"], loader } as any).promise) as any).data.id);
    };
    let publish!: (s: any) => void;
    const App = () => {
      const [snapshots, set] = useState<any>(() =>
        kind === "external" ? { entries: [{ key: ["k"], data: value(0) }] } : undefined,
      );
      publish = set;
      return box(kind === "external" ? h(LaneHydration, { snapshots } as any, h(Reader)) : h(Reader));
    };
    const app = mount(lane, h(App));
    await tick(50);
    for (let id = 1; id <= 6; id++) {
      if (kind === "external") startTransition(() => publish({ entries: [{ key: ["k"], data: value(id) }] }));
      else lane.set(["k"], value(id));
      await tick(30);
    }
    for (let i = 0; i < 6; i++) (gc(), await tick(10));
    const alive = refs
      .map((r) => r.deref())
      .filter(Boolean)
      .map((d: any) => d.id);
    report(
      `memory, 6 ${kind === "external" ? "publications" : "writes"}`,
      `shown=${app.el.textContent} still held=[${alive}]`,
    );
    app.done();
  });
}

// ---- 2 つの root が同じ lane を読む
it("two roots", async () => {
  const lane = createLane();
  lane.set(["k"], "1");
  let loads = 0;
  const Reader = () =>
    h(
      "span",
      null,
      (use(useLane({ key: ["k"], loader: async () => (loads++, await tick(100), "2") }).promise) as any).data,
    );
  const a = mount(lane, box(h(Reader)));
  const b = mount(lane, box(h(Reader)));
  await tick(50);
  lane.invalidate(["k"]);
  await tick(300);
  const refetched = `${a.el.textContent}/${b.el.textContent}`;
  lane.set(["k"], "3");
  await tick(50);
  const written = `${a.el.textContent}/${b.el.textContent}`;
  lane.remove(["k"]);
  await tick(300);
  report(
    "two roots",
    `invalidate=${refetched} set=${written} remove=${a.el.textContent}/${b.el.textContent} loads=${loads}`,
  );
  a.done();
  b.done();
});

// ---- 隠れた画面: 取得が繰り返されないか、同じ処理の中で表示に戻したとき
const hidden = async (lane: any, loader: any, act: (show: (v: boolean) => void) => Promise<void>) => {
  let show!: (v: boolean) => void;
  const Reader = () =>
    h("span", null, `k=${(use(useLane({ key: ["k"], loader, gcTime: 60 }).promise) as any).data}`);
  const body = box(h(Reader));
  const App = () => {
    const [on, set] = useState(true);
    show = set;
    return h(Activity, { mode: on ? "visible" : "hidden" } as any, body);
  };
  const app = mount(lane, h(App));
  await tick(50);
  show(false);
  await tick(20);
  app.frames.length = 0;
  await act(show);
  return app;
};
it("hidden, repeated", async () => {
  const lane = createLane({ warmTime: 60 });
  lane.set(["k"], "0");
  let loads = 0;
  const app = await hidden(
    lane,
    async () => `${++loads}`,
    async (show) => {
      for (let i = 0; i < 3; i++) (lane.invalidate(["k"]), await tick(20));
      const after3 = loads;
      await tick(1000);
      report("hidden: 3 invalidates, then 1s idle", `loads=${after3} then ${loads}`);
      show(true);
      await tick(400);
    },
  );
  report("hidden: revealed after gcTime ran out", `${app.frames.join(" -> ")} loads=${loads}`);
  app.done();
});
for (const op of ["set", "invalidate", "remove"]) {
  it(`same tick ${op}`, async () => {
    const lane = createLane();
    lane.set(["k"], "1");
    const app = await hidden(
      lane,
      async () => (await tick(100), "2"),
      async (show) => {
        if (op === "set") lane.set(["k"], "2");
        else (lane as any)[op](["k"]);
        show(true);
        await tick(700);
      },
    );
    report(`hidden: ${op} + reveal in one task`, app.frames.join(" -> "));
    app.done();
  });
}

// ---- loader の失敗
for (const how of ["urgent", "transition"]) {
  it(`failures ${how}`, async () => {
    const lane = createLane();
    let mode = "fail";
    let loads = 0;
    const loader = async () => {
      loads++;
      await tick(30);
      if (mode === "fail") throw new Error("offline");
      return mode;
    };
    let reset!: () => void;
    const Reader = () => {
      const read = use(useLane({ key: ["k"], loader }).promise) as any;
      return h("span", null, `${read.data}${read.error ? "(error)" : ""}`);
    };
    const app = mount(lane, h(Catch, { expose: (f: any) => (reset = f) } as any, box(h(Reader))));
    await tick(400);
    const first = `${visible(app.el)} loads=${loads}`;
    mode = "ok";
    const retry = () => {
      lane.invalidate(["k"]);
      reset();
    };
    if (how === "urgent") retry();
    else startTransition(retry);
    await tick(500);
    const recovered = `${visible(app.el)} loads=${loads}`;
    mode = "fail";
    lane.invalidate(["k"]);
    await tick(200);
    report(
      `loader fails, ${how} retry, refetch fails`,
      `${first} | ${recovered} | ${visible(app.el)} loads=${loads}`,
    );
    app.done();
  });
}
for (const recover of ["nothing", "publish", "invalidate, then publish"]) {
  it.concurrent(`external timeout ${recover}`, { timeout: 40_000 }, async () => {
    const lane = createLane();
    let retry!: () => void;
    const Reader = () =>
      h("span", null, (use(useLane({ key: ["k"], loader: external } as any).promise) as any).data);
    const app = mount(lane, h(Catch, { expose: (f: any) => (retry = f) } as any, box(h(Reader))));
    await tick(recover === "nothing" ? 25_000 : 11_000); // タイムアウトは 10 秒
    const failed = visible(app.el);
    if (recover.startsWith("invalidate")) lane.invalidate(["k"]);
    if (recover === "publish") lane.set(["k"], "published");
    retry();
    await tick(500);
    const retried = visible(app.el);
    if (recover.startsWith("invalidate")) lane.set(["k"], "published");
    await tick(500);
    report(
      `external timeout, ${recover} + retry`,
      `failed="${failed}" retried="${retried}" end="${visible(app.el)}"`,
    );
    app.done();
  });
}
it.concurrent("external timeout mounted", { timeout: 40_000 }, async () => {
  const lane = createLane();
  const snapshots = { entries: [{ key: ["k"], data: "1" }] };
  const Reader = () =>
    h("span", null, (use(useLane({ key: ["k"], loader: external } as any).promise) as any).data);
  const app = mount(lane, h(Catch, null, box(h(LaneHydration, { snapshots } as any, h(Reader)))));
  await tick(50);
  lane.invalidate(["k"]);
  await tick(11_000);
  report("external timeout after invalidate", visible(app.el));
  app.done();
});

// ---- 無限リスト: loadMore の途中で別の読み手が開く
it("infinite", async () => {
  const lane = createLane();
  let more!: () => void;
  let open!: (v: boolean) => void;
  const spec: any = {
    key: ["list"],
    initialCursor: 1,
    fetchPage: async (cursor: number) => (await tick(150), { id: cursor }),
    nextCursor: (_page: any, cursor: number) => cursor + 1,
  };
  const List = ({ id }: any) => {
    const list: any = useInfiniteLane(spec);
    if (id === "A") more = () => list.loadMore();
    const read: any = use(list.promise);
    return h("span", null, `${id}=${read.data.pages.map((p: any) => p.id).join(",")} `);
  };
  const App = () => {
    const [on, set] = useState(false);
    open = set;
    return h("div", null, box(h(List, { id: "A" }), "a"), on ? box(h(List, { id: "C" }), "c") : null);
  };
  const app = mount(lane, h(App));
  await tick(600);
  app.frames.length = 0;
  more();
  await tick(50);
  open(true);
  await tick(900);
  report("infinite: loadMore, C opens", app.frames.join(" -> "));
  app.done();
});

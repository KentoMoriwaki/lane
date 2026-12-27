// @vitest-environment jsdom
// 別々の操作: 遅いキーの再取得中でも、別のキーの更新はすぐ出るか
import { createElement as h, Suspense, use } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createLane, LaneProvider, useLane } from "@lane";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
it("independent keys", async () => {
  const lane = createLane();
  lane.set(["slow"], "s1");
  lane.set(["k"], "v1");
  const K = ({ k, ms }: any) =>
    use(
      useLane({
        key: [k],
        loader: async () => {
          await tick(ms);
          return "s2";
        },
      }).promise,
    ).data as any;
  const el = document.createElement("div");
  const root = createRoot(el);
  root.render(
    h(
      LaneProvider,
      { lane } as any,
      h(Suspense, { fallback: "…" }, h(K, { k: "slow", ms: 600 }), " ", h(K, { k: "k", ms: 1 })),
    ),
  );
  await tick(100);
  lane.invalidate(["slow"]);
  await tick(50);
  lane.set(["k"], "v2");
  await tick(100);
  const during = el.textContent;
  await tick(900);
  console.log(`RESULT independent keys: 100ms after set "${during}", finally "${el.textContent}"`);
  root.unmount();
});

// @vitest-environment jsdom
// 推奨案の preload。描画の外で読み始め、あとから開いた読み手がそれを使うか
import { createElement as h, startTransition, Suspense, use, useState } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { createRequestLane } from "../request-store";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

for (const how of ["urgent", "transition"]) {
  for (const when of ["none", "in flight", "done", "done, then invalidated"]) {
    it(`${when} / ${how}`, async () => {
      let loads = 0;
      const lane = createRequestLane(async ({ version }) => {
        loads++;
        await tick(200);
        return `v${version}`;
      });
      let open!: (b: boolean) => void;
      const Reader = () => h("span", null, use(lane.useRead("k")));
      const App = () => {
        const [isOpen, setOpen] = useState(false);
        open = setOpen;
        return isOpen ? h(Suspense, { fallback: "…" }, h(Reader)) : "closed";
      };

      const el = document.createElement("div");
      const root = createRoot(el);
      root.render(h(App));
      await tick(50);
      if (when !== "none") {
        lane.preload("k");
        lane.preload("k");
        await tick(when === "in flight" ? 100 : 400);
      }
      if (when.endsWith("invalidated")) {
        lane.invalidate("k");
        await tick(10);
      }

      const frames: string[] = [];
      const t0 = performance.now();
      new MutationObserver(() => {
        const text = [...el.childNodes]
          .map((n: any) => (n.style?.display === "none" ? "" : n.textContent))
          .join("");
        if (frames.at(-1)?.split("@")[0] !== text)
          frames.push(`${text}@${Math.round(performance.now() - t0)}ms`);
      }).observe(el, { attributes: true, characterData: true, childList: true, subtree: true });
      if (how === "urgent") open(true);
      else startTransition(() => open(true));
      await tick(800);
      console.log(
        `RESULT preload ${when.padEnd(22)} | open ${how.padEnd(10)} | loads=${loads} | ${frames.join(" -> ")}`,
      );
      root.unmount();
    });
  }
}

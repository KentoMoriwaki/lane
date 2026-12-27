/**
 * 推奨案の最小実装。lane 本体ではなく、設計を確かめるためだけのもの。
 *
 * - React の store に入れるのは「どのリクエストを見せるか」だけ。中身は不変。
 * - 結果はリクエストをキーにした WeakMap に置く。リクエストが不要になれば一緒に消える。
 * - store を作るだけでは loader は走らない。読む側が初めて必要としたときに走る。
 */
import * as React from "react";
import { use, useLayoutEffect, useState } from "react";

type Request = { readonly key: string; readonly version: number };
type Store = { set(next: Request): void };
type Entry = { latest: Request; store: Store; readers: Set<() => void> };
type Result = Promise<string> & { status?: "fulfilled"; value?: string };

const createStore = (React as any).unstable_createStore as (initial: Request) => Store;

export function createRequestLane(
  loader: (request: Request) => Promise<string>,
  // 表示中のキーは invalidate の時点で読み始める。false なら次の描画まで待つ
  { eager = true }: { eager?: boolean } = {},
) {
  const entries = new Map<string, Entry>();
  const versions = new Map<string, number>();
  const results = new WeakMap<Request, Result>();

  function nextRequest(key: string): Request {
    const version = (versions.get(key) ?? 0) + 1;
    versions.set(key, version);
    return Object.freeze({ key, version });
  }

  function entryFor(key: string): Entry {
    let entry = entries.get(key);
    if (!entry) {
      const latest = nextRequest(key);
      entry = { latest, readers: new Set(), store: createStore(latest) };
      entries.set(key, entry);
    }
    return entry;
  }

  function read(request: Request): Result {
    let result = results.get(request);
    if (!result) {
      const started: Result = loader(request);
      // 完了の印。transition の外で初めて use() しても fallback を挟まない（#128 と同じ）
      started.then(
        (value) => {
          started.status = "fulfilled";
          started.value = value;
        },
        () => {},
      );
      results.set(request, (result = started));
    }
    return result;
  }

  return {
    useRead(key: string): Promise<string> {
      const [, rerender] = useState(0);
      const entry = entryFor(key); // state には持たず、毎回キーで引く
      const request = use(entry.store as any) as Request;

      // remove のためだけの購読
      useLayoutEffect(() => {
        const wake = () => rerender((n) => n + 1);
        entry.readers.add(wake);
        return () => void entry.readers.delete(wake);
      }, [entry]);

      return read(request);
    },

    preload: (key: string) => read(entryFor(key).latest),

    invalidate(key: string) {
      const entry = entryFor(key);
      entry.latest = nextRequest(key);
      if (eager && entry.readers.size > 0) read(entry.latest);
      entry.store.set(entry.latest);
    },

    set(key: string, value: string) {
      const entry = entryFor(key);
      const settled: Result = Promise.resolve(value);
      settled.status = "fulfilled";
      settled.value = value;
      entry.latest = nextRequest(key);
      results.set(entry.latest, settled);
      entry.store.set(entry.latest);
    },

    /**
     * store.set は必ず transition になり、古い値がしばらく残る。だから store ごと捨て、
     * 表示中の読み手は urgent に起こす。隠れた読み手は購読していないので、古い store への
     * set で React に再レンダーさせる（次の描画ではキーから新しい store を引く）。
     */
    remove(key: string) {
      const entry = entries.get(key);
      if (!entry) return;
      entries.delete(key);
      for (const wake of [...entry.readers]) wake();
      entry.store.set(Object.freeze({ key, version: -1 }));
    },
  };
}

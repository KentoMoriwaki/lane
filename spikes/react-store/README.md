# lane の土台を React の store にできるか

React に提案中の `createStore` / `use(store)`（[facebook/react#38728](https://github.com/facebook/react/pull/38728)、未マージ）を土台にすると、lane の API を変えずに、更新待ちの間の表示の食い違いをなくせるかを確かめた記録。計測は 2026-12-27。

**結論: できる。** ただし React 側のマージ待ち。安定版の React だけで同じ挙動にする方法は見つからなかった。`packages/lane` は変更していない。

## 推奨する形

実装は [`request-store.ts`](./request-store.ts)。

```ts
store = createStore({ key, version: 1 }); // 作るだけ。loader は走らない

const request = use(storeFor(key)); // 毎回キーで引く。state には持たない
const promise = read(request, loader); // WeakMap<Request, Promise> になければ読み始める
```

| 持ち主 | 持つもの |
| --- | --- |
| React の store | どのリクエストを見せるか。中身は不変で、「画面に出ているもの」と「次のもの」を React が区別する |
| lane の `WeakMap` | リクエストごとの結果。リクエストが不要になれば一緒に消える |
| lane の購読 | `gcTime`、pending 表示、`remove`、表示中のキーの先読み。React は読み手の情報を公開していない |

- `invalidate` は `store.set({ key, version: 2 })`。表示中のキーはその場で読み始める。描画まで待つと、親子で別のキーを読むときに取得が直列になる（子の開始が 0ms → 200ms）。
- `store.set` は transition の外で呼んでも必ず transition になる。古い値をすぐ消す `remove` は `set` では表せないので、store を捨てて読み手を urgent に起こす。
- `preload` は描画の外で `read` を呼ぶだけ。

## 結果

A が `k` を表示中に更新する。`→` は画面の変化、`…` は fallback。

| 場面 | lane 0.10.0 | `screen-value` | `promise-in-store` | 推奨案 |
| --- | --- | --- | --- | --- |
| `set` のコミット待ちの間に C を開く | ❌ A=1, C=2 | A=1, C=1 → そろって 2 | 同左 | 同左 |
| 再取得中に C を開く | C は … のあと、A より遅れて出る | A=1, C=1 → そろって 2 | 同左 | 同左 |
| `set` / `invalidate` と同時に C へ遷移 | C=2 | ❌ C=1 のまま止まる | C=2 | C=2 |
| 隠れている間に `invalidate` / `remove` | 表示時に … → 2 | 同左 | 同左 | 裏で取得し、表示時にすぐ 2 |

- **`screen-value`**: 安定版 React だけで「画面に出ている値を読み、コミット時に切り替える」案。描画中のコードは、自分が書き込みと同じ transition にいるかを判別できない。
- **`promise-in-store`**: 0.10.0 に 37 行足して 15 行消した版。store に promise を入れ、store を hook の state に持つ。動くが、`storeFor` が読み込みを兼ねるため state と、表示に戻ったときの `useLayoutEffect` のチェックが残る。既存テストは 364 件中 5 件が落ちる。4 件は今の食い違いや fallback を固定していたテスト、1 件は WeakRef の回収を模擬したテスト。

### `cache()` に読み込みを任せない理由

React の client 版 `cache()` はコミットで結果を手放す。store に version を入れ、読み込みを `cache()` にした場合の loader の合計回数:

| | `cache()` | `cache()` + `useMemo` | 結果を lane が持つ |
| --- | --- | --- | --- |
| 表示後に別の読み手が増える | 2 | 2 | 1 |
| 画面を離れて戻る | 2 | 2 | 1 |
| 再取得中に C を開く | 3 | 5 | 2 |

別々の `<Suspense>` にいる読み手は、最初の取得が終わる前でも `cache()` を共有しない（2 回取得する）。また、コミット待ちの値が、無関係な urgent の描画にも見える。

## 決めていないこと

1. **隠れた `<Activity>` で取得を許すか。** 推奨案では、隠れた読み手がいるキーを `invalidate` すると裏で取得が走る。描画中のコードは自分が隠れているかを知れない。今の lane は意図的に避けている（`docs/consistency.md` の Activity の節）。避けるなら `promise-in-store` の形になる。
2. **`isInvalidationPending`。** 再取得が始まったあとに開いた読み手では `true` にならない。
3. **`set` の直後、同じ処理の中で transition を使わずに `<Activity>` を表示に戻すと、** 古い値が一度出てから新しい値になる（`promise-in-store` で確認）。`store.set` が transition になるため。

推奨案では `gcTime`、`external`、hydration / SSR、`useLanesAll`、`useInfiniteLane`、loader の失敗をまだ試していない。

## React 側の状況（2026-12-27）

- レビュー待ち。API 名は `unstable_createStore`。
- 12/21 に、更新待ちの間に読み手が urgent に再描画されると、確定済みの値を見失うことがあるという報告が出ている。`probes/typing.test.ts` は lane で近い操作をしたもので、`promise-in-store` では起きなかった。
- store を同時に使える root は 1 つという制約がある。

## 動かし方

```sh
./setup.sh   # React の CI ビルドと、0.10.0 に patches/ を当てた lane を用意する
LANE=released npx vitest run --reporter=verbose --silent=false probes/request.test.ts
```

`LANE` は `released` / `screen-value` / `promise-in-store` と、表示に戻ったときのチェックを外した `released-no-check` / `promise-in-store-no-check`。結果は合否ではなく、`RESULT` の行を読む。

React の CI ビルド（run 50514167742、`753c99a`）は **2027-03-19 に期限切れ**。それ以降は `REACT_RUN` に新しい run を渡す。マージ後なら experimental 版の npm パッケージでよい。

| ファイル | 見ているもの |
| --- | --- |
| `request.test.ts` | 推奨案と lane を同じ 9 場面で比較 |
| `preload.test.ts` | 推奨案の preload |
| `version.test.ts` | 結果の置き場所（`cache()` / `useMemo` / lane） |
| `reveal.test.ts` | 隠れている間の変更と `<Activity>` の表示 |
| `isolation` / `navigate` / `more` | 食い違い、更新と遷移、キー切り替え、`remove`、`useLanesAll`、pending |
| `independent` / `typing` | 遅いキーが他を止めないか、更新待ちの間の入力 |
| `scope2.test.ts` | `cache()` を読み手同士が共有する範囲 |

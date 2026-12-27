# lane の土台を React の store にできるか

React に提案中の `createStore` / `use(store)`（[facebook/react#38728](https://github.com/facebook/react/pull/38728)、未マージ）を土台にすると、lane の API を変えずに、更新待ちの間の表示の食い違いをなくせるかを確かめた記録。計測は 2026-12-27。

**結論: できる。** lane 本体に組み込んだ版（`request`）で、既存テスト 410 件中 406 件が通る。残る 4 件は、今の食い違いや fallback を「現状」として固定しているテスト。ただし React 側のマージ待ちで、安定版の React だけで同じ挙動にする方法は見つからなかった。`packages/lane` は変更していない。

## 推奨する形

lane 本体に組み込んだものが [`patches/request.patch`](./patches/request.patch)（`b8368a3` に当てる）。考え方だけを短く書いたものが [`request-store.ts`](./request-store.ts)。

```ts
store = createStore(request1); // 作るだけ。loader は走らない

const request = use(store); // この描画が見るべきリクエストを React が選ぶ
const promise = results.get(request) ?? load(); // 結果は WeakMap<Request, Promise>
```

| 持ち主 | 持つもの |
| --- | --- |
| React の store | どのリクエストを見せるか。中身は不変で、「画面に出ているもの」と「次のもの」を React が区別する |
| lane の `WeakMap` | リクエストごとの結果。リクエストが不要になれば一緒に消える |
| lane の購読 | `gcTime`、pending 表示、`remove`、表示中のキーの先読み。React は読み手の情報を公開していない |
| `useLane` の state | つなぎ先の store。隠れたツリーが別の理由で再レンダーされても、読み込みを始めないため |

- `invalidate` は、次のリクエストを `store.set` する。表示中のキーはその場で読み始める。描画まで待つと、親子で別のキーを読むときに取得が直列になる（子の開始が 0ms → 200ms）。
- `store.set` は transition の外で呼んでも必ず transition になる。古い値をすぐ消す `remove` は `set` では表せないので、store を捨てて読み手を urgent に起こす。
- `preload` は描画の外で読み始めるだけ。

## 結果

A が `k` を表示中に更新する。`→` は画面の変化、`…` は fallback。

| 場面 | main | `screen-value` | `promise-in-store` | `request`（推奨） |
| --- | --- | --- | --- | --- |
| `set` のコミット待ちの間に C を開く | ❌ A=1, C=2 | A=1, C=1 → そろって 2 | 同左 | 同左 |
| 再取得中に C を開く | C は … のあと、A より遅れて出る | A=1, C=1 → そろって 2 | 同左 | 同左 |
| `set` / `invalidate` と同時に C へ遷移 | C=2 | ❌ C=1 のまま止まる | C=2 | C=2 |
| 隠れている間に `invalidate` / `remove` | 表示時に … → 2 | 同左 | 同左 | 同左 |

採用しなかった案（どちらも 0.10.0 へのパッチ）:

- **`screen-value`**: 安定版 React だけで「画面に出ている値を読み、コミット時に切り替える」。描画中のコードは、自分が書き込みと同じ transition にいるかを判別できない。
- **`promise-in-store`**: store に promise を直接入れる。動くが、store を作ることが読み込みを兼ねる。

## lane 本体に組み込んで分かったこと

`request` と `main` を、既存テストと `probes/edge.test.ts` で比べた。`edge` は開発・本番ビルドの両方で確認した。

| 見たもの | 結果 |
| --- | --- |
| `gcTime` / `warmTime`、`external` の弱参照、loader の失敗、`fallback`、`cancel` | 既存テストがそのまま通る |
| `LaneHydration` | 通る。`useLane` が publication の系譜（`LaneHydrationSourceContext`）を見て読み直す分岐は不要になる |
| `useLanesAll` / `useInfiniteLane` | 通る。`loadMore` の途中で開いた別の読み手も、同じ長さのリストを出す（`main` は fallback になり、遅れて出る） |
| SSR | 通る |
| hydration の途中で `set` | `main` は、まだ hydration していない境界でエラーになる。`request` はエラーなしで両方が一緒に変わる |
| 同じ lane を読む 2 つの root | `invalidate` / `set` / `remove` とも両方に届く。transition が絡む場合は未確認 |

組み込むときの注意:

- **失敗した結果の次は、store を作り直す。** urgent な描画には「画面に出ているもの」が渡るので、`store.set` だけだと、エラー境界を同じ処理の中でリセットしても同じ失敗をまた受け取る（`external` で確認）。
- **owner への依頼（`refresh`）を描画のたびに出さない。** `refresh` が描画を起こすため。読み込みを始めたときと、読み手が現れたときだけにする。
- **`gcTime` で捨てた store について、React は何も知らせない。** `<Activity>` が表示に戻ったときの `useLayoutEffect` のチェックは残る（比べるのは promise ではなく store）。
- **各キーの最初の値は、store を捨てるまで残る。** React の store が初期値を持ち続けるため（hydration で使う）。キーごとに 1 つ。

### `cache()` に読み込みを任せない理由

React の client 版 `cache()` はコミットで結果を手放す。store に version を入れ、読み込みを `cache()` にした場合の loader の合計回数:

| | `cache()` | `cache()` + `useMemo` | 結果を lane が持つ |
| --- | --- | --- | --- |
| 表示後に別の読み手が増える | 2 | 2 | 1 |
| 画面を離れて戻る | 2 | 2 | 1 |
| 再取得中に C を開く | 3 | 5 | 2 |

別々の `<Suspense>` にいる読み手は、最初の取得が終わる前でも `cache()` を共有しない（2 回取得する）。また、コミット待ちの値が、無関係な urgent の描画にも見える。

## 決めること

1. **隠れた `<Activity>` で取得を許すか。** どちらも同じ設計でできる。
   - `request`（推奨）: 取得しない。今の方針のまま。
   - `request-loads-hidden`: 裏で取得し、表示時は fallback なし。`external` のキーでは、見えていない画面のために `refresh`（ルートの再取得）が走る。既存テストは 402 件。`request-store.ts` もこちらの挙動。
2. **`isInvalidationPending`。** 再取得が始まったあとに開いた読み手では `true` にならない。
3. **`set` の直後、同じ処理の中で transition を使わずに `<Activity>` を表示に戻すと、** 古い値が一度出てから新しい値になる。`main` は最初から新しい値を出す。
4. **`external` がタイムアウトしたあとの再試行。** `request` では、公開か `invalidate` があるまで失敗のまま。`main` では、初めて表示する読み手がエラー境界に届かず、fallback のまま待ち直す（安定版の React でも同じ。`docs/api-reference.md` の記述と違う）。

まだ試していないこと: 実際の Next.js（React を内蔵しているので差し替えが要る）、transition が絡む複数の root。

## React 側の状況（2026-12-27）

- レビュー待ち。API 名は `unstable_createStore`。
- 12/21 に、更新待ちの間に読み手が urgent に再描画されると、確定済みの値を見失うことがあるという報告が出ている。`probes/typing.test.ts` は lane で近い操作をしたもので、起きなかった。
- store を同時に使える root は 1 つという制約がある。

## 動かし方

```sh
./setup.sh   # React の CI ビルドと、patches/ を当てた lane を用意する
LANE=request npx vitest run --reporter=verbose --silent=false probes/request.test.ts
npx vitest run lanes/request/__tests__   # 既存テスト
```

`probes/` は合否ではなく、`RESULT` の行を読む。`LANE` に指定できるもの:

- main（`b8368a3`）系: `main` / `request` / `request-loads-hidden`
- 0.10.0（`c363798`）系: `released` / `screen-value` / `promise-in-store` と、表示に戻ったときのチェックを外した `released-no-check` / `promise-in-store-no-check`

React の CI ビルド（run 50514167742、`753c99a`）は **2027-03-19 に期限切れ**。それ以降は `REACT_RUN` に新しい run を渡す。マージ後なら experimental 版の npm パッケージでよい。

| ファイル | 見ているもの |
| --- | --- |
| `request.test.ts` | `request-store.ts` と lane を同じ 9 場面で比較 |
| `edge.test.ts` | SSR、hydration、メモリ、複数の root、失敗と再試行、無限リスト、隠れた画面 |
| `preload.test.ts` | `request-store.ts` の preload |
| `version.test.ts` | 結果の置き場所（`cache()` / `useMemo` / lane） |
| `reveal.test.ts` | 隠れている間の変更と `<Activity>` の表示 |
| `isolation` / `navigate` / `more` | 食い違い、更新と遷移、キー切り替え、`remove`、`useLanesAll`、pending |
| `independent` / `typing` | 遅いキーが他を止めないか、更新待ちの間の入力 |
| `scope2.test.ts` | `cache()` を読み手同士が共有する範囲 |

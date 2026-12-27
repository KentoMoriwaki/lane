#!/usr/bin/env bash
# React #38728 の CI ビルドと、比較用の lane（元の版 + patches/）を用意する。
# 必要なもの: gh（ログイン済み）, pnpm, git の履歴に c363798 と b8368a3 があること。
set -euo pipefail
cd "$(dirname "$0")"

RELEASED=c363798                   # use-lane 0.10.0
MAIN=b8368a3                       # 2026-12-27 の main
REACT_RUN="${REACT_RUN:-50514167742}" # facebook/react の CI run（753c99a）。2027-03-19 に期限切れ

if [ -e lanes ] || [ -e react-build ]; then
  echo "lanes/ か react-build/ が残っています。消してからやり直してください。" >&2
  exit 1
fi

pnpm install --ignore-workspace

# ビルドは分割されているので、必要なパッケージだけ node_modules に重ねる
gh run download "$REACT_RUN" -R facebook/react -p '_build_*_experimental' -D react-build
for pkg in react react-dom scheduler; do
  mkdir -p "node_modules/$pkg"
  for shard in react-build/*/oss-experimental/"$pkg"; do
    [ -d "$shard" ] && cp -R "$shard/." "node_modules/$pkg/"
  done
done

lane() { # lane <元の版> <名前> [patch...]
  local base="$1" out="lanes/$2"; shift 2
  mkdir -p "$out"
  git -C "$(git rev-parse --show-toplevel)" archive "$base:packages/lane/src" | tar -x -C "$out"
  for patch in "$@"; do patch -s -d "$out" -p1 < "patches/$patch.patch"; done
}
lane "$MAIN" main
lane "$MAIN" request request
lane "$MAIN" request-loads-hidden request-loads-hidden
lane "$RELEASED" released
lane "$RELEASED" released-no-check released-no-check
lane "$RELEASED" screen-value screen-value
lane "$RELEASED" promise-in-store promise-in-store
lane "$RELEASED" promise-in-store-no-check promise-in-store promise-in-store-no-check

node -e 'const r = require("react"); console.log("React", r.version, "createStore:", typeof r.unstable_createStore)'

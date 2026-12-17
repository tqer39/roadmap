# 開発言語の選定

## 要件

取り組みとタスクを管理する CLI を保ちながら、同じデータを Cloudflare Workers と D1 で動く画面と API へ移す。
Python の CLI と TypeScript のアプリを、同じ入口（`mise run check`）で検査する。

## 候補

いまの Python/uv の CLI を続ける案、TypeScript/pnpm へ一本化する案、両方を並べて持つ案を比べる。

## 選定理由

Python/uv の CLI と TypeScript/pnpm のアプリ（React、shadcn/ui、Cloudflare Workers、D1）を並べて持つ。
TypeScript は Workers と React の型と道具が揃っていて、Python は既存の CLI とテストをそのまま使えるため。
pnpm と Python を一緒に扱えるのは mise-project だけなので、共通設定にはこれを使う。
検証の範囲は、Python の Ruff・架空サンプルの検証・pytest と、TypeScript の Biome・tsc・Vitest・Vite のビルド。
macOS と Linux で同じ検証コマンドを使う。CLI のトークン保管は macOS のキーチェーンに対応する。

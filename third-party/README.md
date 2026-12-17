# 配布元に含まれない許諾文

ビルド時の収集で照合する、配布元の許諾文と最小限のパッケージ情報です。
最終的な一覧はビルドで生成します。依存の版が変わった場合は原文を再確認します。
ビルド時にネットワークから取得しません。

- `cloudflare-vite-plugin/LICENSE`: npm の `@cloudflare/vite-plugin` 1.72.2 に本文が含まれないため、
  [公式リリースタグ](https://github.com/cloudflare/workers-sdk/releases/tag/%40cloudflare%2Fvite-plugin%401.72.2) が指す
  [固定コミットの原文](https://github.com/cloudflare/workers-sdk/blob/d075a365c9ea0e9d7016090b39601e826f63b205/LICENSE-MIT) を保存。
- `@cfworker__json-schema@4.1.1`: MCP の配布コードに取り込まれた依存。
  [npm 配布物](https://registry.npmjs.org/@cfworker/json-schema/-/json-schema-4.1.1.tgz) の名前・版・識別子と、
  npm の `gitHead` が指す [固定コミットの原文](https://github.com/cfworker/cfworker/blob/5409fdc2bd144f68e8b28c61c71fcb16600000a6/LICENSE.md) を保存。
- `content-type@1.0.5`: MCP の配布コードに取り込まれた依存。
  [npm 配布物](https://registry.npmjs.org/content-type/-/content-type-1.0.5.tgz) の名前・版・識別子と LICENSE を保存。

これらは元の依存のライセンスに従います。

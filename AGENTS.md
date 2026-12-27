# AGENTS.md

LLM がこのリポジトリを更新するときの決まり。

## データと接続先

タスクの正本は API（Cloudflare D1）。実データをリポジトリに書かない。
エージェントは認証した `/mcp` を使い、MCP がないときは CLI と `--json` を使う。
checkout ごとに git 管理外の `roadmap.toml` を用意する。設定なしでは CLI は止まる。

```toml
source = "api"
api_url = "https://roadmap.example.com"
```

個人用トークンは管理者が画面で発行し、macOS では
`mise run repo:token:save -- https://roadmap.example.com` の隠し入力へ登録する。
秘密値を設定ファイル・環境変数・コマンド引数・ログへ書かない。
CLI のトークン保管は現在 macOS のキーチェーンだけに対応する。

## 操作

```bash
mise run repo:roadmap -- initiatives --json
mise run repo:roadmap -- list --stuck --json
mise run repo:roadmap -- next --json
mise run repo:roadmap -- show T-1 --tree --json
mise run repo:roadmap -- show T-1 --notes --version --json
mise run repo:roadmap -- show garden --version --json
mise run repo:roadmap -- add garden "種をまく" --parent T-1
mise run repo:roadmap -- status T-2 in_progress --expected-version 3
mise run repo:roadmap -- block T-2 "資材の到着待ち"
mise run repo:roadmap -- unblock T-2
mise run repo:roadmap -- depend T-2 T-3
mise run repo:roadmap -- phase T-2 実装
mise run repo:roadmap -- parent T-2 T-1
mise run repo:roadmap -- schedule T-2 --start 2027-01-10 --due 2027-01-12 --estimate 3
mise run repo:roadmap -- link T-2 https://example.com/issues/2
mise run repo:roadmap -- gantt --json
mise run repo:roadmap -- milestones --json
mise run repo:roadmap -- add-milestone garden "種まきを始める" 2027-03-01
mise run repo:roadmap -- edit-initiative garden --title "庭づくり" --summary "野菜を育てる"
mise run repo:roadmap -- edit-milestone M-3 --date 2027-03-08 --expected-version 1
mise run repo:roadmap -- remove-milestone M-3
mise run repo:roadmap -- validate --json
```

例の名前・ID は架空。実際の ID と版は読み取った応答から使う。
以前に読んだ内容に基づく更新には、その応答の `version` を `--expected-version` で渡す。
409 は再読して判断し、自動で上書きしない。
応答を失った書き込みは、エラーに示す `--op-id` と `--expected-version` を使い、引数を変えず再送する。
確定した失敗は理由に従い、`op_aborted` は新しい操作 ID でやり直す。
API にない編集は対応する操作を実装してから行う。
Issue・PR の URL は対応するタスクへ記録する。依頼で別担当に任せた場合は更新しない。

`notes` に `同期元: ` があるタスクは `mise run repo:sync`（[README](README.md#作業の-item-と-pr-を自動で写す)）が更新する。
題名・状態は手で変えず、元の Item・GitHub の PR・Linear の Issue を変える（Linear は期限と、Issue 同士の依存・親子も）。本番への `--apply` は依頼された場合だけ行う。

### Linear を使っている場合

`同期元: linear:` のタスクがあるか、オーナーから指示があるときだけ従う。ほかの環境には当てはまらない。

- 新しい計画のタスクは Linear に作る。roadmap には次の同期で写る。roadmap への追加は禁止しないが、同期の結果に「Linear に無い手書き」として数が出る。
- ボットの日々の作業（Orca の Item）と、Item のない PR は Linear に作らない。同期が roadmap に写す。
- Issue に当たる作業では、PR に Issue の番号を書き、Item に Issue の URL を付ける。二重のタスクにならず、Linear の連携があれば状態も進む。
- 題名・状態・期限と Issue 同士の依存・親子は Linear で変える。roadmap で変えると 409（`linear_managed`）と直す先の URL が返る。別の操作で回避しない。
- 開始日・見積もり・工程・待ちの理由・引き継ぎ・取り組みと、Item や手書きのタスクが相手の依存・親子は roadmap に書く。
- `notes` を書き換えるときは、`同期元: linear:` と次の `Linear <番号>` の行を残す。印は同期だけが付け外しする。

- `status`: backlog / todo / in_progress / in_review / done / canceled。
- `depends_on`: 先に done が必要なタスク。循環・不存在・親子間の依存は禁止。
- `blocked_reason`: 人や外部の待ち。解消したら `unblock`。
- 次にできるタスク: todo、依存がすべて done、待ちの理由なし。
- `phase`: 調査・設計・実装・検証・リリース。推測で埋めない。
- `parent`: 任意の深さの階層。子は親の依存も待つ。進捗は末端から集計する。
- 日付と見積もりは任意。ガントの日付なしタスクは依存と見積もりから自動配置する。

## 開発と検証

- `worker/`: Hono の Worker。書き込みは `POST /api/ops/<操作>` から Durable Object の Hub を通す。
- `worker/ops/`: 入力検証。既存タスク更新には読んだ版が必要。不明な引数は拒否する。
- D1 を更新する SQL は `worker/hub/` だけに置く。
- `web/`: React の画面。`GET /api/board` と `/api/live` の通知で取り直す。
- `shared/`: 共通の型。`migrations/data/` と `migrations/auth/`: 表の定義。
- `sample/seed.sql`: 架空のデータ。開発とテストだけに使い、本番へ自動投入しない。
- `src/roadmap/sync.py`: 作業の Item と GitHub の PR からの同期。設定の実物はリポジトリの外に置く。
- `src/roadmap/`: CLI。YAML はサンプル・テスト・移行・退避だけに残す。
- `schema/roadmap.schema.json`: YAML の形。YAML のテストには `source = "yaml"` を明示する。

`mise run repo:setup` の後、`mise run repo:dev` で手元の D1 とサンプルを使う。
`.dev.vars` の `DEV_LOGIN` は localhost 専用。本番に設定しない。
認証テストは偽の GitHub とテスト用トークンを使い、実サービスは使わない。
Vite の Cloudflare プラグインは 1 系に留め、2 系への更新は設定との互換性を別途確認する。

コミット前に `mise run check` と lefthook のフックを通す。
全フックは `mise run repo:hooks:check -- --all-files`、導入は `mise run repo:hooks:install`。
`git status --short` で対象を確認し、`git add <path> ...` で明示する。`git add -A`・`.` は使わない。
データとコードの変更は分け、`dist/`・資格情報・退避データをコミットしない。
PR・push のための検査 CI は追加しない。

## 公開と運用

実データ、個人名、アカウント固有の ID・ドメイン・ログイン名・絶対パスをコード・文書・画像へ入れない。
設定・秘密値・Terraform の state はリポジトリ外で管理する。
変更や配布物を公開する前の検査は [README](README.md#公開前の検査) と [設計書 8.1](docs/design/agents-realtime-db.md#81-決まり) に従う。
ロックと停止印は checkout 単位であり、別端末や別 worktree には効かない。
移行・復旧は [運用手順](docs/runbooks/maintenance.md) を読み、全書き込み入口を停止してから行う。
本番のアクセス・デプロイ・秘密値同期は依頼で明示された範囲だけ実行する。

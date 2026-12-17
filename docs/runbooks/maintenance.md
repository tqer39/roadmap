# データの移行・更新・復旧

タスクの正本は API（D1）。この手順は管理者が対象環境と影響を確認して実行する。
秘密値・SQL・書き出し・作業記録は git 管理外のアクセス制限された場所に置く。
接続先の ID と資格情報を公開のログへ出さない。

## 書き込みを止める

1. 作業用の UUID を決め、`roadmap admin maintenance close --work-id <UUID>` で Hub を閉じる。
2. `status` で closed、owner が自分の作業 ID、待機ゼロ、inflight なしを確かめる。
   応答が失われたら同じ作業 ID で再送する。ほかの作業が占有していたら進めない。
3. 全端末・clone・worktree・定期実行・エージェントの入口を停止し、確認をリポジトリ外に記録する。
   ローカルの `.roadmap.lock` と `.roadmap-freeze` はほかの checkout に効かない。
4. 更新後に件数・依存・親子・履歴・認証を検証し、同じ作業 ID で `open` する。

読み取りは保守モード中も可能。書き込みを再開できない場合は `release` で閉じたまま占有だけを解放する。
所有者を引き継ぐ `takeover` は、旧作業が停止したことを確かめてから行う。

## バックアップと復旧

データ DB と認証 DB を分けて扱う。更新前に両方の D1 の export を取り、Time Travel の bookmark を控える。
具体的な構文は [D1 export](https://developers.cloudflare.com/d1/best-practices/import-export-data/) と
[Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) を参照する。
書き込みを止めた状態で取得し、対象と終了結果を記録する。

復旧は書き込み停止後、現在の bookmark を控えてから指定時点へ戻す。
復旧後に件数・依存の循環・親子・履歴の時刻を検証し、Hub を開く。
認証 DB を戻すと失効したトークンやセッションが戻る可能性があるため、データ DB と同じ時点へ機械的に戻さない。
Worker のコードを戻す場合も、DB のスキーマとの互換性を確かめる。

### 認証 DB を止めるとき

Hub の保守モードはデータ DB の書き込みだけを閉じる。ログイン・OAuth callback・ログアウト・
個人用トークンの発行と失効による `AUTH_DB` の更新は止まらない。
このアプリには、認証の書き込みを一括停止して、進行中の要求がなくなったことを照会する機能はない。
認証 DB の退避・復旧では、次の停止を別に行う。

1. Hub を閉じ、管理者が Worker へのすべての新規要求を外側で遮断する。
   例として、アプリへの経路を一時的に外すか、D1 に結び付けないメンテナンス応答へ向ける。
   Custom Domain と通常の route だけでなく、workers.dev・version / preview / deployment URL・service binding などの入口も対象にする。
   管理者による通常の D1 書き込みや外部の書き込み元も止め、各入口からアプリに到達しないことを確認する。
2. 遮断前に受理された認証要求について、応答や実行の完了を運用側の記録で照合し、
   進行中の処理がなく、`AUTH_DB` への書き込みが終わったことを確認する。既存の WebSocket も終了させる。
   経路の変更だけで進行中の要求が終了したとは扱わない。固定時間の待機や、最近の書き込みがないことだけでも判断しない。
   全要求の完了を確認できる観測手段がない場合は、停止を確認できないので退避・復旧を進めない。
3. 停止を維持して export や復旧と検証を行う。復旧により失効状態も変わるため、
   必要なセッション・トークンの失効を管理者が検証してから、入口の経路を戻し、Hub を開く。

この代替手順は管理者が自分の配置で用意するもので、自動化も実環境での検証もしていない。
入口の遮断や実行完了を確認できない環境では、アプリの機能だけで安全な認証 DB の停止はできない。
Cloudflare の [実行時間の制限](https://developers.cloudflare.com/workers/platform/limits/#duration) でも、
接続が続く HTTP 要求には一律の終了時間がない。
[workers.dev の無効化](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/#disabling-workersdev) だけでは、
ほかの version / preview / deployment URL は無効にならないため、入口を個別に確認する。

## YAML から初めて取り込む場合

通常の開発では不要。YAML は移行元・テスト・退避としてだけ使う。
CLI の `migrate counts/export --remote` は現在 macOS の同期済みキーチェーンを使う。
この経路を使う場合は Cloudflare 用の一式を後述の同期で準備する。他の OS は管理者が自分の認証済み Wrangler で
同じ表と全項目を取得して照合し、この helper が対応しているとは扱わない。
移行先は表のある空の D1 とし、作業中は Hub とすべての YAML の書き込み入口を停止する。
詳細な停止条件と失敗時の判断は [設計書 5.3](../design/agents-realtime-db.md#53-yaml-からの移行1-回だけ) に従う。

1. 移行元の checkout の `roadmap.toml` に、`source = "yaml"` を保ったまま移行先の `api_url` を設定する。

   ```toml
   source = "yaml"
   api_url = "https://roadmap.example.com"
   ```

   移行先の画面で管理者が発行した書き込み権限の個人用トークンを、同じ API URL に対して登録する。
   macOS では `mise run repo:token:save -- https://roadmap.example.com` の隠し入力を使う。
   `admin maintenance status` の読み取りで接続先と管理者の権限を確かめてから、
   [書き込みを止める](#書き込みを止める) の順に Hub を閉じ、すべての YAML の書き込み入口も停止する。
   `source` を API に切り替えるのは比較が済んだ後の手順 6 だけとする。
2. `migrate snapshot` でコミットからリポジトリ外へ固定し、`verify-snapshot` を通す。
3. 固定したスナップショットから `migrate sql` で SQL を作る。
   `mise run repo:migrate:check-sql -- <snapshot> <sql>` が成功するまでは流さない。
4. 本番の検査には `migrate counts --remote` を使い、空の DB であること、接続先、bookmark、保守モードの占有を確認し、管理者が SQL を適用する。
   応答が失われた場合は結果不明として止め、自動で削除や取り込み直しをしない。
5. 本番は `migrate export <出力先> --remote` で YAML へ書き出し、`migrate compare <snapshot> <出力先>` で全項目と長いメモを比較する。
   counts と export の既定はローカルなので、本番の照合で --remote を省略しない。
6. 全入口の `roadmap.toml` を `source = "api"` と同じ API URL に切り替える。
   トークンと読み取りを確認してから Hub を開き、確認できた入口だけを再開する。
7. 移行元の実データをリポジトリから消す。履歴に実データがあるリポジトリを公開しない。

`migrate` と `admin` の引数は `mise run repo:roadmap -- <コマンド> --help` で確認できる。
設定がない状態でも `migrate source api --api-url <URL>` で接続先を用意できる。
API での `archive` は移動せず空配列を返す。閉じたタスクも D1 の同じ表に保持する。

## 任意の macOS 秘密値同期

標準の開発は `.dev.vars` を使い、この同期は不要。
`scripts/secrets-sync` は、専用の 1Password サービスアカウントから macOS のキーチェーンへ同期する任意の道具。
利用者が専用 vault を用意し、その vault だけを読めるサービスアカウントを作る。
`ROADMAP_OP_VAULT` は必須で、既定の保管庫はない。参照の上書きも同じ vault に限定する。
廃止した `ROADMAP_OP_SHARED_VAULT` が残っていれば同期は停止する。

サービスアカウントのトークンの保存先はサービス `roadmap-op`、アカウント `service-account`。
利用者がキーチェーンアクセスで登録し、エージェントに直接読み出させない。
`repo:secrets:sync` の既定は開発用だけ。`--stage prod|cloudflare|all` は利用者が対象を確認して明示する。
`--exec` は 1Password を読まずに同期済みの値だけを使う。
開発用の同期値で起動する場合は、`uv run --locked python scripts/secrets-sync --exec pnpm dev` を明示する。
このコマンドは DB の用意をしないので、先にローカルの移行とサンプル投入を済ませる。
GitHub 認証を使う場合は、`.dev.vars` の `DEV_LOGIN` を空にしてから再起動する。
同期元には開発用 App の Client ID・Client secret と、実際の GitHub ID を含む許可一覧を用意する。
`DEV_LOGIN=dev` のままでは GitHub を経由せず、許可一覧に開発利用者の id 0 がなければ拒否される。

| 項目名の既定 | 欄 |
| --- | --- |
| `roadmap-github-oauth-dev` / `roadmap-github-oauth-prod` | `client_id`・`client_secret` |
| `roadmap-cookie-secret-dev` / `roadmap-cookie-secret-prod` | `password` |
| `roadmap-allowed-logins` | `value` |
| `roadmap-cloudflare` | `api_token`・`account_id` |

これらは製品の参照規約。項目名の上書きに使う変数名は、表の既定名から先頭の `roadmap-` を除き、
残りを大文字にして `-` を `_` に置き換え、`ROADMAP_OP_` と `_ITEM` で挟む。
たとえば `roadmap-github-oauth-dev` の上書きは `ROADMAP_OP_GITHUB_OAUTH_DEV_ITEM`、
`roadmap-cloudflare` は `ROADMAP_OP_CLOUDFLARE_ITEM` に、新しく使う項目名を設定する。
欄は `ROADMAP_OP_<STAGE>_<変数名>_FIELD`、参照全体は同じ接頭辞の `_REF`。
[1Password の参照構文](https://www.1password.dev/cli/secret-reference-syntax) に従い、値ではなく参照だけを設定する。

# 任意の Terraform 構成

デプロイボタンを使う場合は不要。
`cloudflare/` は Worker の枠・D1 2 つ・OAuth 用 KV・任意の Custom Domain を管理する。
コード・binding・Durable Object の migrations は Wrangler が管理する。

```bash
mise run repo:infra:check
```

この検査は backend なしの init・validate・mock_provider のテストで、実際の state と資格情報を使わない。
provider の更新時は `mise run repo:infra:lock` で lockfile を更新する。

## 実環境へ設定する値

既定値のない次の変数を、管理者がリポジトリ外の tfvars または実行環境から渡す。
既存環境では現在の値をそのまま渡さないと名前や配置の変更になる。
Worker と両 D1 の名前は Wrangler 設定と必ず一致させ、KV と D1 の binding の ID も outputs と照合する。
別の名前を使う場合は、自分の git 管理外の Wrangler 設定を用意し、Vite の `configPath` と
Wrangler の `--config` で同じ設定をビルド・移行・配置のすべてに渡す。
名前や ID が不一致のままデプロイすると別の資源が作られる可能性があるため、先に止める。

| 入力 | 用途 |
| --- | --- |
| `account_id` | Cloudflare アカウント |
| `worker_name` | 既存または新規 Worker の名前 |
| `d1_data_name`・`d1_auth_name` | データ用・認証用 D1 の名前 |
| `oauth_kv_title` | OAuth 用 KV の名前 |
| `d1_location_hint` | 作成時の配置の希望。指定しない場合は明示的に null |
| `custom_domain`・`zone_id` | 任意のドメインと zone。既存の割り当てを維持する場合は両方必須 |

S3 backend の `bucket`・`key`・`region` も既定値なしで、`-backend-config` により渡す。
既存環境では同じ state の場所を必ず保持する。変更は別途レビューする state 移行が必要。
Cloudflare と S3 の資格情報は実行時だけ渡し、tfvars・コード・ログには書かない。
[provider](https://github.com/cloudflare/terraform-provider-cloudflare/tree/v5.30.0/docs/resources) と
[S3 の部分設定](https://developer.hashicorp.com/terraform/language/backend/s3) を参照する。

## 初回と更新

初回は Custom Domain を設定せずに枠を作り、Worker の本番アプリと binding を配置してからドメインを追加する。
配置のない Worker には Custom Domain を追加できない。
ドメイン追加の前に、対象 Worker の配置・2 つの D1・KV の binding を照合する。
Terraform 管理のドメインにはビルドで `ROADMAP_WORKERS_DEV=false` を指定し、
`ROADMAP_CUSTOM_DOMAIN` は使わない。

既存資源には `prevent_destroy` を置く。削除・置き換えを回避するために外さない。
同名の資源が既にある場合は、取り込む対象と ID を確認した別の変更として扱い、自動で置き換えない。
plan の対象と差分を管理者が確認し、想定しない変更があれば apply しない。
このリポジトリのモックは本番 plan や API の動作の証明にはならない。

## D1 の read_replication

固定版 provider 5.30.0 には、未指定の `read_replication` から計算値の恒常差分が出る
[既知の issue #7522](https://github.com/cloudflare/terraform-provider-cloudflare/issues/7522) がある。
両 D1 の `ignore_changes = [read_replication]` は既存モードを保持するための限定した回避策。
計算値や名前・アカウント・配置全体は無視しない。
レプリカを管理対象に加える場合は、実際のモードを確認し、モードの明示とこの回避策の除去を同時に扱う。
静的な空 DB と非空 DB の fixture は、再 plan で ID と計算値を保持することを検査する。
実 API の refresh や本番での無害性は検証しない。

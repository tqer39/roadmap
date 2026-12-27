# roadmap

人とエージェントが同じタスクを読み書きできる、小規模なチーム向けのセルフホスト型プロジェクト管理ツールです。
共用のホスト版は提供しておらず、利用者がそれぞれ自分の Cloudflare 環境に構築して使います。Cloudflare Workers 上で動き、データの正本は D1 です。

![架空のサンプルデータを表示したカード画面](docs/images/sample-board.png)

- カード・一覧・ガントチャートで、進捗、工程、親子関係、依存、待ちの理由を確認できます。
- スマホのガントは題名を棒の上に固定し、動いているタスクから表示します。範囲と 1 日の幅は切り替えられます。
- 複数の画面へ WebSocket で更新を知らせ、最新のデータを取り直します。
- MCP、HTTP API、CLI から同じ操作を使えます。版の照合で更新の衝突を検出します。
- GitHub でのサインイン、利用者の許可一覧、個人用トークン、MCP の OAuth に対応します。

架空のサンプルには「庭の手入れ」「本棚アプリ」「旅行の計画」があります。
カードには進捗と工程が並び、ガントには「野菜を決める → 土を用意する → 種をまく」の依存が表示されます。
本の登録の下には子タスクがあり、詳細から親の付け替えと解除ができます。
サンプルは `sample/seed.sql` にあり、実際の取り組みのデータは同梱しません。

## 手元で試す

[mise](https://mise.jdx.dev/getting-started.html) を用意し、次を実行します。
mise は 2026.12.8 以降を使います。内容を確認した checkout で実行すると、その設定を信頼し、必要なツールを自動導入します。
Python、Node.js、pnpm などの版は `.standards/mise.project.toml` で固定しています。

```bash
mise run repo:setup
mise run repo:dev
```

`repo:setup` は依存を入れ、`sample/dev.vars.example` を非公開の `.dev.vars` に写し、lefthook を入れます。
`repo:dev` は手元の D1 2 つへマイグレーションを適用し、空の DB にだけ架空のサンプルを入れ、Vite を起動します。
通常は `http://localhost:5173` を開きます。使用中なら端末に表示された URL を使います。
既定の `DEV_LOGIN=dev` は localhost だけで GitHub を省略でき、本番用の認証情報やキーチェーンは不要です。
`.dev.vars` に長いランダムな `COOKIE_SECRET` を用意し、実際の秘密値は example に戻さないでください。
開発中に GitHub 認証を使う場合は、開発用 App を別に作り、callback を `http://localhost:5173/oauth/callback` にします。
`.dev.vars` の `DEV_LOGIN` を空にし、その App の `GITHUB_CLIENT_ID`・`GITHUB_CLIENT_SECRET` と、
自分の実際の GitHub ID を含む `ALLOWED_GITHUB_LOGINS` を設定してから開発サーバーを再起動してください。
`DEV_LOGIN=dev` が残っている間は GitHub を経由しません。同期済みの値で起動する場合も同じ設定が必要です。

```bash
mise run check
mise run repo:hooks:check -- --all-files
```

`check` は lint・型・整形・Python と Worker と画面のテスト・Terraform のモック・ビルド・標準との整合を検査します。
実サービスへのデプロイは行いません。フックは lefthook です。
タスク定義は `.standards/mise.project.toml` を編集し、dev-standards の plan / apply で生成します。
`mise.toml` は直接編集しません。コマンド一覧は `mise run repo:tasks` にあります。

## 自分の Cloudflare にデプロイする

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tqer39/roadmap)

ボタンの利用には公開済みのソースリポジトリ、GitHub アカウント、Cloudflare アカウントが必要です。
自分の公開フォークから立てるときは、ボタンのリンクの `url=` を自分のリポジトリに変更してください。

1. ボタンを押し、最初に Git アカウント（GitHub）を接続します。
   途中で接続すると入力した値が消えるため、ほかの欄を埋める前に済ませてください。
2. 複製先のリポジトリ名と Worker 名を決めます。Worker 名の初期値は `roadmap` です。
   同じアカウントの別環境と違う名前にしてください。
   **D1 の `DB` と `AUTH_DB` は、それぞれ「+ 新規作成」に変更してください。**
   2026-12-20 の実機検証では、同じアカウントにある `roadmap-data`・`roadmap-auth` が初期値で選択されました。
   両方ともほかの環境と違う名前にし、KV も新しい資源にしてください。
   既存の D1 を選ぶと、その DB にマイグレーションが実行されるため、送信前に必ず見直します。
3. GitHub の Settings → Developer settings → GitHub Apps → New GitHub App で App を登録します。
   Homepage URL は予定する公開 URL、Callback URL は `https://<自分のホスト名>/oauth/callback` にします。
   このアプリはログイン時のユーザー情報だけを使うので、リポジトリの権限・Webhook・秘密鍵は不要です。
   Webhook の Active を外し、Client ID を控えて Client secret を発行してください。
   OAuth App を使う場合は同じ Settings 内の OAuth apps → New OAuth App で同じ URL を登録します。
   詳細は [GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) と
   [OAuth App](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app) を参照してください。
4. 下の表の秘密値 4 つと、通常の変数 `TIME_ZONE` を入力します。
   `DEV_LOGIN` の入力欄はありません。本番には設定しません。
5. **送信前に**、自動入力されたビルド・デプロイの両コマンド欄を、
   [下のコマンド](#cloudflare-のビルドデプロイコマンド) へそれぞれ書き換えます。
   「詳細設定」のビルド変数欄で、変数名に `SKIP_DEPENDENCY_INSTALL`、変数値に `1` を入力してから送信します。
   通常の変数 `TIME_ZONE` や秘密値 4 つの欄には追加しません。
   デプロイはデータ用と認証用の両 D1 にマイグレーションを適用してから Worker を配置します。
6. 実際の公開 URL を App の Homepage と Callback に反映し、許可一覧の先頭の利用者でサインインします。
   サインイン開始から **10 分以内** に GitHub の認可を済ませてアプリに戻ってください。
   期限切れや再試行を促す表示が出たら、トップから再度サインインします。
   DB は空で始まります。「取り組みを追加」で題名と目的を入力してください。
   ID は英小文字・数字・ハイフンを使います。英語の題名からは候補が入り、日本語の題名では自分で入力します。
   作成した取り組みの「タスクを追加」で題名を入力すると、最初のタスクを作れます。工程は任意です。
   CLI のインストールは不要です。架空の例なら、題名「庭の手入れ」、目的「家庭菜園を始める」、ID `garden`、
   タスク「育てる野菜を決める」の順に入力します。
   現在、作成した取り組みの ID・題名・目的を変更する操作はありません。保存前に確認してください。
   保存結果を確認できないときは入力を保持し、「同じ内容を再送」で二重作成せずに確認できます。
   CLI や MCP も使う場合は [接続手順](#cli-と-mcp-の接続) を参照してください。

| 名前 | 値と用途 |
| --- | --- |
| `GITHUB_CLIENT_ID` | App の Client ID |
| `GITHUB_CLIENT_SECRET` | 同じ App の Client secret |
| `COOKIE_SECRET` | 環境ごとに新しい乱数。例: `mise run repo:cookie-secret:generate` |
| `ALLOWED_GITHUB_LOGINS` | `login:数値のGitHub id` のカンマ区切り。先頭が管理者 |
| `TIME_ZONE` | 通常の変数。完了日などの基準。既定は `Asia/Tokyo`。必要なら `UTC` などに変更 |

日本語の手順を使う読者が日本時間の日付で扱えるよう、時間帯の既定は `Asia/Tokyo` にしています。
秘密値ではなく `vars` の 1 か所にだけ表示されます。

GitHub の数値の id は `https://api.github.com/users/<login>` の `id` で確認します。
許可一覧が空・不正なら誰もサインインできません。`dev:0` は本番で使いません。
`sample/dev.vars.example` の COOKIE_SECRET は localhost 専用です。本番では新しく生成した乱数を入力してください。
localhost 以外では空・公開例・32 文字未満の鍵を拒否します。32 バイト乱数の base64・hex 形式は使えます。
DEV_LOGIN や id 0 の許可項目が残っている場合も、サインイン・API・MCP は設定エラー（503）で止まります。
GitHub の接続先を変える `GITHUB_OAUTH_URL`・`GITHUB_API_URL` はテスト用です。本番で公式以外の値が残っている場合も、同じ 503 で止まります。
上の最初の 4 値は Worker の秘密値として設定し、リポジトリには保存しません。
入力の説明は `package.json` の `cloudflare.bindings`、必須の秘密値は `wrangler.jsonc` の `secrets.required` にあります。

### ボタンが用意する範囲

2026-12-19 に [Cloudflare の公式仕様](https://developers.cloudflare.com/workers/platform/deploy-buttons/) を確認しました。
ボタンはソースを利用者のアカウントへ複製し、Workers Builds の連携を作ります。
依存導入の pnpm は `package.json` の `packageManager` で手元と同じ版に固定しています。
[Workers Builds の版の選択](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/#pnpm-version-selection) に従い、
公式仕様では、先行する自動依存導入が有効な場合も、Corepack は `packageManager` の pnpm 12.18.0 を最優先で選びます。
送信前にコマンド欄を下の mise のコマンドへ書き換えます。先行導入の有無にかかわらず、同じコマンドを使います。
指定版の mise が PATH にない場合は公式配布物を固定 SHA-256 で検証してキャッシュへ導入し、この実行の間だけ checkout の mise.toml を信頼します。終了時に記録を削除し、利用者の恒久的な信頼設定は増やしません。
Node.js と pnpm だけを自動導入して PATH を整え、Cloudflare の認証情報をそのまま利用します。手元のキーチェーンや secrets-sync は要求しません。
自動依存導入はソースのタスクでは置き換えられません。停止にはビルド変数 `SKIP_DEPENDENCY_INSTALL` が必要です。
Wrangler 設定から D1・KV・Durable Object を自動作成して結び付ける仕様です。
この構成は D1 2 つ（`DB`・`AUTH_DB`）、KV 1 つ（`OAUTH_KV`）、SQLite の Durable Object（`HUB`）です。
秘密値は `.dev.vars.example` の 4 つ、通常の変数は Wrangler の `vars` から入力欄を作ります。
説明を `package.json` の `cloudflare.bindings` から読みます。値の発行は利用者が行います。
手元用の `sample/dev.vars.example` はボタン用とは別にし、`DEV_LOGIN` は `vite dev` のときだけ宣言します。
確認した公式仕様に、新規資源の選択を強制する設定は見当たりませんでした。名前と作成方法は手順 2 で確認してください。
ボタンは GitHub App の登録・秘密値の生成・許可する利用者の判断・Custom Domain の取得は行いません。
2026-12-20 に、公開版のボタンから Worker 1 つ・D1 2 つ・KV 1 つを別名で新規作成し、初回配置を確認しました。
送信前に両コマンドを下の mise のコマンドへ変更し、「詳細設定」で `SKIP_DEPENDENCY_INSTALL=1` を設定したところ、
初回から自動依存導入がスキップされ、ビルドとデプロイは 1 回で成功しました（3 分 12 秒）。
新規 D1 2 つへのマイグレーション計 3 件の適用、GitHub App でのサインイン、取り組みとタスクの作成、
再読み込み後の保存、カードとガントの表示を確認しました。
ビルド用 API トークンは同じアカウントの既存トークンが自動選択されたため、初回の新規発行は未確認です。
既定のコマンドのまま送信した場合と、この環境での CLI・MCP 接続も未確認です。

### Cloudflare のビルド・デプロイコマンド

初回ボタンの入力画面では、**送信前に**ビルド・デプロイの両欄を次のコマンドへ書き換えます。
既存 Worker・本番では、この設定をリポジトリへ取り込んだ後、Settings → Build の両コマンド欄を先に保存し、その後にビルド変数を設定します。
依存導入を含まない旧コマンドのまま、先行導入だけを停止しないでください。

`SKIP_DEPENDENCY_INSTALL=1` は **Build variables and secrets**（ビルド変数）の設定です。
Worker の実行時 vars や秘密値の欄とは別であり、`wrangler.jsonc` の `vars` にも追加しません。

- 初回は「詳細設定」のビルド変数欄へ、変数名 `SKIP_DEPENDENCY_INSTALL`・変数値 `1` を送信前に入力します。
  2026-12-20 の実機検証で、初回から先行する自動依存導入が止まり、下の `repo:install:web` で導入できることを確認しました。
- 作成済みの Worker は、Settings → Build → Build Variables and Secrets に設定します。

ビルド変数の設定は [Workers Builds の設定仕様](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#build-settings)、
先行導入を停止する変数は [build image の仕様](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/#skip-dependency-install) を参照してください。

ビルドコマンド欄:

```bash
roadmap_mise_env="$(node scripts/mise-run.mjs --prepare)" && eval "$roadmap_mise_env" && mise run repo:install:web && mise run repo:build
```

デプロイコマンド欄:

```bash
roadmap_mise_env="$(node scripts/mise-run.mjs --prepare)" && eval "$roadmap_mise_env" && mise run repo:deploy:apply
```

前処理は Node.js の標準機能だけで動き、固定版 mise の導入・PATH・実行中だけの信頼を用意します。
取得や検証に失敗した場合は mise のタスクへ進みません。終了時に信頼の記録を削除します。
`PNPM_VERSION`・`MISE_VERSION` や広い信頼設定を追加する必要はありません。
試験・本番はそれぞれの Worker の資源と権限を使い、同じコマンドでも設定を共有しません。
実機の再試験では、先行導入がある場合はそのログで pnpm 12.18.0 を確認します。
`repo:install:web` のログでも同じ版を確認し、`repo:build` へ進むことを確認してください。

### 手元から更新する場合

この経路はボタンなどで Worker・2 つの D1・KV を作成済みの場合に使います。
新規の資源がない状態では、移行を先に実行するこのコマンドでは初回配置できません。
Cloudflare の認証を自分の環境で用意し、Worker の秘密値を設定した後、
`mise run repo:deploy:cloudflare` を実行します。これは用意した認証を使い、両 DB のマイグレーションとデプロイを行います。
`repo:deploy` は macOS キーチェーンへ秘密値を同期済みの運用専用タスクです。一般の更新手順では使いません。
既存資源を使う場合は、自分の binding の ID を git 管理外の Wrangler 設定へ渡してください。
Vite の `cloudflare({ configPath: ... })` と Wrangler の `--config` で同じ設定を指定し、
ビルド・移行・デプロイの Worker 名と binding が一致することを確認します。
外部設定を使う場合は、同じ設定を使うよう対応する mise タスクを調整してください。この設定変更を含む手動の初回構築は未確認です。
Vite の指定は [プラグイン API](https://developers.cloudflare.com/workers/vite-plugin/reference/api/)、
設定は [Wrangler](https://developers.cloudflare.com/workers/wrangler/configuration/) と
[秘密値](https://developers.cloudflare.com/workers/configuration/secrets/) を参照してください。

既定は `workers.dev` です。Custom Domain を Wrangler に管理させる場合だけ、
ビルド時の `ROADMAP_CUSTOM_DOMAIN` に自分のホスト名を指定します。対象アカウントに有効な zone が必要です。
Terraform で管理する場合は `ROADMAP_WORKERS_DEV=false` を指定し、両変数は併用しません。
既存のドメイン割り当ては変数を消すだけでは外れません。
[Cloudflare の手順](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) に従ってください。
任意の Terraform 構成は [infra/](infra/README.md) にあります。

既存の GitHub Actions デプロイは、公開リポジトリで `DEPLOY_WITH_ACTIONS=true` を設定した場合だけ動きます。
利用する場合は Workers Builds の連携を外し、`CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` を GitHub Secrets に用意します。
アプリの 4 つの秘密値は Worker 側に設定します。複数のデプロイ経路を同時に有効にしないでください。
この Actions 経路は、リポジトリに保存された Wrangler 設定を使い、git 管理外の外部設定には対応しません。
Actions のビルドと配置も同じ mise タスクを使い、配置の資格情報はビルド後の `repo:deploy:apply` にだけ渡します。
別名の Worker・DB や外部の binding 設定を使う場合はこの経路を有効にせず、
[設定を指定する手動更新](#手元から更新する場合) を使ってください。
PR・push の検査 CI は追加せず、ローカルの lefthook で検証します。

## CLI と MCP の接続

CLI はリポジトリ直下の、git 管理外の `roadmap.toml` で接続先を選びます。
新しい clone・worktree ごとに設定します。設定なしでは読み書きとも止まり、YAML へ自動で切り替わりません。

```toml
source = "api"
api_url = "https://roadmap.example.com"
```

画面上部の「個人用トークン」で管理者が名前と権限を選び、発行します。
一度だけ表示される値をコピーし、macOS では次の隠し入力に貼り付けます。
トークンはキーチェーンに保存し、コマンド引数や環境変数へ入れません。

```bash
mise run repo:token:save -- https://roadmap.example.com
mise run repo:roadmap -- next --json
mise run repo:roadmap -- show T-1 --version --json
mise run repo:roadmap -- status T-1 in_progress --expected-version 3
```

CLI のトークン保管は現在 macOS のキーチェーン専用です。
Linux・Windows では MCP の OAuth または自分の認証済み HTTP クライアントを使います。
YAML は移行・テスト・退避用だけに残し、利用するときは `source = "yaml"` を明示します。
通常のタスク操作は [AGENTS.md](AGENTS.md) を参照してください。
実行環境は 1〜64 文字の自由入力で、空白だけの値と制御文字は使えません。以前の環境名もそのまま保存・取得できます。
新しい環境名を使う前に、利用する全 clone・worktree の CLI とスキーマを更新してください。
更新前の CLI は手元の固定一覧で API の応答も検証するため、新しい環境名を含むボードの読み取りを拒否します。

MCP クライアントには `https://<自分のホスト名>/mcp` を Streamable HTTP の接続先として登録します。
ブラウザで GitHub にサインインし、読む権限（`mcp:read`）・書く権限（`mcp:write`）を同意画面で選びます。
設定のキーはクライアントごとに異なるため、そのクライアントの remote MCP / OAuth の手順に従ってください。
`next_tasks`、`show_task`、`add_initiative`、`edit_initiative`、`add_task`、`set_status` などを CLI と同じ検証で使えます。

### 取り組みの題名と目的

追加した後でも、題名と目的を変えられます。ID は変えられません。

- **画面**: カードの「編集」から変えます。書く権限がないときは出ません。
- **CLI**: `edit-initiative`（例は [AGENTS.md](AGENTS.md)）
- **MCP**: `edit_initiative`

変えた欄だけを書きます。読んだ後にほかで変わっていれば断るので、読み直してから変えます。
作業の Item・PR・Linear からの同期は、すでにある取り組みの題名と目的を書きません。

### マイルストーン

取り組みごとに、名前と日付を持つ節目を置けます。ガントの先頭の帯に、進めているすべての取り組みの節目が日付の順に並びます。

- **画面**: 「マイルストーンを追加」で足し、帯の行を押すと変更と削除ができます。
- **CLI**: `milestones`・`add-milestone`・`edit-milestone`・`remove-milestone`（例は [AGENTS.md](AGENTS.md)）
- **MCP**: `list_milestones`・`add_milestone`・`edit_milestone`・`remove_milestone`

画面に出るのは、14 日前より後の日付で、進めている取り組みのものだけです。ほかは CLI か MCP で見て変えます。
Linear とは同期しません。YAML には置き場がないので、YAML への書き出しにも含まれません。

## 作業の Item と PR を自動で写す

`repo:sync` は、エージェントの作業を Item で管理するツールの Item と GitHub の PR を読み、タスクとして roadmap に写します。
一方向で、元のツールと GitHub には書き込みません。AI は使わず、同じ入力からは同じ結果になります。
そのツールの CLI（設定の `item_command`）と、サインイン済みの `gh` が PATH に必要です。
CLI は `list`・`item list --bot <id> --all --limit <件数> --cursor <続き>` に `--json` で答えるものに対応します。
CLI の接続設定（`roadmap.toml` とトークン）も使います。

```bash
mise run repo:sync                # 足すものと変えるものの一覧だけ（dry-run）
mise run repo:sync -- --apply     # 書き込む
```

設定は `sample/sync.example.toml` を `~/.config/roadmap/sync.toml` へ写し、自分の環境に合わせて書き換えます。
実際のリポジトリ名などが入るので、リポジトリの外に置きます。別の場所は `--config` で指定します。
書き込みには `edit_task` と、`add_task`・`set_status` の `completed` に対応した版の Worker が必要です。先にデプロイしてください。

| 元の状態 | タスクの状態 |
| --- | --- |
| Item: Planned | `todo` |
| Item: In progress | `in_progress`。レビューを待てる（下書きでない）開いた PR があれば `in_review` |
| Item: Waiting | `in_progress` と待ちの理由 |
| Item: Needs you | `in_progress` と待ちの理由（`返事待ち: ` と質問） |
| Item: Done / Canceled | `done` / `canceled` |
| Item のない PR: 開いている / 下書き | `in_review` / `in_progress` |
| Item のない PR: merged / closed | `done` / `canceled` |

- **対応の印**: 追加するタスクの `notes` に Item の uid か PR の node ID を書きます。手元に対応表はありません。
  対応は印だけで決まり、後から人や Item がリンクを足し引きしても変わりません。
- **Item と PR**: Item 1 件をタスク 1 件にし、紐づく PR はリンクにします。
- **Item のない PR**: 人が作り、開いたまま 24 時間たったものだけを足します。多くの PR は後から Item に紐づくか
  すぐ閉じるためです。足した後は閉じるまで追い、Item に紐づいたらその Item のタスクとして引き継ぎます。
  引き継いだ Item は印に残します。Item のタスクが別にあれば、PR だけのタスクは統合の印を付けて中止にします。
  終わったタスクは、動いている Item には引き継がず、新しいタスクを足します。
  bot の PR とアーカイブ済みのリポジトリの PR は写しません。
- **手書きのタスク**: 印のないタスクは変えません。同じ PR のリンクか同じ題名の手書きのタスクがあれば、
  二重に足さず一覧に `=` で示します。ただし手書きのほうが終わっていて元が動いていれば、別の作業として足します。
- **写したタスク**: 題名・状態・リンクの追加・`同期: ` で始まる待ちの理由だけを更新します。
  人が書いた待ちの理由、工程、親、依存、日程は変えません。取り組みは「未分類」から動かすだけです。
  状態の正本は元の Item と GitHub なので、roadmap 側で変えた状態は次の同期で戻ります。
- **過去の作業**: `since` より前に終わった Item と、それより前に作られた PR は足しません。
  任意の `completed_since` を指定すると、その日時より前に完了・取りやめになった、まだ写していないものを足しません。
  動いているものと、写し済みのタスクの更新には影響しません。指定した場合は、Item のない PR のうち
  その日時以後（最長 30 日前まで）に merge・close されたものも、作成から 24 時間たった後に足します。
- **完了日**: Item が終わった日か、PR の merge・close の日を使います。日付は同期する Mac の時間帯です。
  元の日時を読めないときと、統合で中止にしたときは、同期した日になります。写し済みの完了日は直しません。
- **同時の実行**: この Mac で `--apply` が動いている間、2 つ目の `--apply` は何もせず失敗で終わります。
- **読み取りの失敗**: 読めなかったものや一覧から消えたものは、完了や中止にせず今のまま残します。
  読めた分だけを写し、終了コードは 1 です。書き込みの失敗と設定の誤りも 0 以外になります。

### Linear の Issue も写す（任意）

設定に `[linear]` を書き、`enabled = true` にすると、Linear のチームの Issue も同じ同期で写します。
Linear には書き込みません。`[linear]` がないか `enabled = false` なら読みもせず、動きは変わりません。
`command` には、`list-issues --team <チーム> --include-archived --json` を付けると
`{"ok": true, "result": {"issues": [...], "truncated": ..., "meta": {...}}}` を返す CLI を指定します。
依存・子・PR は `issue <番号> --relations --children --attachments --depth 1 --json` で 1 件ずつ読みます。
動いている Issue と、2 日以内に変わった Issue だけを、6 件ずつ同時に読みます。

**定期実行で使っている場合は、先にそちらの版を更新してから設定に `[linear]` を足してください。**
`[linear]` を知らない版は設定の誤りとして止まり、Item と PR の同期も止まります。版を戻すときは、先に設定から消します。

- **正本**: 題名・状態・期限は Linear です。同期以外が roadmap 側で変えようとすると、CLI・MCP・画面のどれでも
  409（`linear_managed`）で断り、直す先の Issue の URL を返します。Issue 同士の依存と親子も同じです。
  これは書き間違いを防ぐためのもので、権限の境界ではありません。
  工程・開始日・見積もり・待ちの理由は変えません。取り組みは「未分類」から動かすだけです。
- **依存と親子**: Issue 同士のものは Linear が正本です。roadmap だけにある Issue 同士の依存と親子は消えます。
  Linear 以外のタスクが相手のものは残します。Linear 以外の親があるタスクには、Linear の親を写しません。
  相手が保管済みか、読めなかったときも残します。新しく足した Issue の依存と親は、次の回に付きます。
- **状態**: Linear の状態の種類で決めます。Triage と Backlog は `backlog`、Unstarted は `todo`、Started は `in_progress`
  （`review_states` の名前なら `in_review`）、Completed は `done`、Canceled と Duplicate は `canceled` です。
- **完了日**: Linear で最後に更新された日を使います。
- **残すもの**: 読めなかった Issue と、削除などで一覧から消えた Issue のタスクは、今のまま残します。
  消えた Issue に動いている Item が合流しているときだけ、状態・待ちの理由・PR をその Item に合わせます。閉じるのは、印を外してから手で行います。
  一部しか読めなかったときは、読めた分だけを写し、終了コードは 1 です。その間は、同じ作業の Issue を見落として
  二重にしないように、PR か Issue の URL を持つ Item と、PR だけのタスクを新しく足しません。
  Issue の一覧は読めて詳細だけを読めないときに待つのは、その Issue の最後の更新から 24 時間までです。
- **写さない値**: 開始日より前や 2000〜2099 年の外の期限と、循環や親子の間になる依存は、roadmap に書けません。
  失敗にはせず、今の値を残して一覧に `*` で示します。今の親が新しい依存と合わないときは、親なしにします。
- **Item との合流**: Item に Issue の URL が付いているか、同じ PR を持てば、Item のタスクは足しません。
  PR は Issue に付いたもの、タスクのリンク、URL で結んだ Item のものを使います。Item の状態は Issue のタスクを変えません。
  既にある Item や PR だけのタスクは、`合流先: ` の印を付けて中止にします。対応がなくなれば元の状態に戻します。
  一度リンクになった PR は消えないので、URL を外しても PR が同じ間は合流したままです。
  終わった Issue には、そこに無い PR も持つ Item を合流させません。
- **知らせ**: 一覧の `*` と、`--json` の `linear` に出します。終了コードは変えません。
  Item はすべて終わったのに Issue が開いているもの、その逆、保管していない Issue が `notice_at`（既定 200）件を
  超えたことを示します。件数はワークスペース全体で数えます。
  合流で中止にしたタスクを待つタスクも示します。依存は人が決めたものなので、付け替えは手で行います。

同じ作業の手書きのタスクが既にあるときは、`enabled = true` にする前に対応の印を付けます。

```bash
mise run repo:sync -- --link-linear                          # 印を付ける組と、値の違いの一覧だけ
mise run repo:sync -- --link-linear --pick T-12=ABC-3        # 自動で決まらない組を指定する
mise run repo:sync -- --link-linear --pick T-12=ABC-3 --apply
```

題名が 1 対 1 で合うものだけを結びます。同じ題名が 2 つ以上あるものと、Issue は動いているのにタスクが
終わっているものは、`?` で示すだけです。途中で失敗したら、同じコマンドをそのまま実行し直せます。
変えるのは `notes` だけで、題名・状態・期限は同期を有効にしたときに Linear に揃います。一覧の「違います」を先に確かめ、roadmap の期限を残したいものは Linear に入れてください。
有効にする前に、`enabled = true` にした設定の写しを `--config` で渡すと、消える依存・親子・期限を dry-run で見られます。

Issue を削除したタスクを閉じるときや、Linear を使うのをやめるときは、印を外すと roadmap で変えられるようになります。

```bash
mise run repo:sync -- --unlink-linear T-12           # 印を外すタスクの一覧だけ。all なら全部
mise run repo:sync -- --unlink-linear T-12 --apply
```

`enabled = false` にしただけでは印が残り、制限も残ります。印を外したタスクは手書きとして扱い、Issue の番号だけを `notes` に残します。

**この制限を持つ版へ更新するときは、同期を動かす clone を先に、Worker を後に更新します。**
新しい同期は古い Worker でも動きます。逆の順にすると、同期を更新するまで、Linear から写したタスクの追加と更新、
`--link-linear` が 409 で失敗します。その間に Item が Issue へ合流すると、Item のタスクだけが中止になり、
Issue のタスクは同期を更新するまで現れません。戻すときは Worker を先に戻します。

## 更新と退避

更新前にデータ用と認証用の D1 をそれぞれ退避し、変更した migrations を確認します。
`mise run repo:bootstrap` と `mise run check` を通してから、自分が選んだデプロイ経路を使います。
DB の表は自動で元に戻らないので、コードだけを戻して互換性が保てるとは限りません。

D1 の [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) は Free で 7 日、Paid で 30 日です。
長期の退避には [D1 export](https://developers.cloudflare.com/d1/best-practices/import-export-data/) を使い、
SQL・認証情報・移行用の YAML をリポジトリ外のアクセス制限された場所へ保存します。
復旧・YAML からの取り込み・書き込み停止の詳細は [運用手順](docs/runbooks/maintenance.md) にあります。
`events` は更新履歴ですがバックアップの代わりではありません。認証 DB の復旧は失効状態にも影響するため別に判断します。

## 制限と費用

2026-12-17 の公式文書による目安です。無料を保証せず、アカウント全体の利用量を確認してください。

| 対象 | Free の主な枠・費用の基準 |
| --- | --- |
| [Workers](https://developers.cloudflare.com/workers/platform/pricing/) | 動的リクエスト 10 万/日。Paid は月額最低 5 USD と超過利用分 |
| [D1](https://developers.cloudflare.com/d1/platform/pricing/) | 読み取り 500 万行/日、書き込み 10 万行/日、合計 5 GB |
| [KV](https://developers.cloudflare.com/kv/platform/pricing/) | 読み取り 10 万キー/日、書き込み 1,000 キー/日、保存 1 GB |
| [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) | SQLite 版は Free 対応。要求 10 万/日、実行時間 13,000 GB-s/日 |

この構成は静的アセットも Worker を先に通すため、画面の配信も Worker の要求枠を使います。
Free の枠を超えると操作が失敗する場合があります。ビルド、独自ドメイン、ほかのサービスの費用も別に確認してください。
全体のデータを取得する画面と 1 つの Hub による書き込み直列化は、小規模の利用を想定しています。
多数の同時更新や非常に大きいボードの性能は未検証です。
開発用ログインは本番で使えず、CLI のキーチェーン対応と MCP クライアントの OAuth 対応にも制限があります。

## 公開前の検査

自分の変更やビルドした配布物を公開する前に、秘密値や個人の情報が含まれていないかを確認します。
`scripts/check_public.py` は gitleaks と固定文字列の語一覧で、本文と相対パスを検査します。
一覧は git 管理外の UTF-8 ファイル（1 行 1 語、BOM・空行・前後空白なし）に置きます。
値や検出した本文はログへ出しません。実際の語は公開する人が決め、一覧自体を公開物へ含めません。

```bash
mise run repo:public:check -- --terms-file /private/terms.txt --tracked
mise run repo:public:check -- --terms-file /private/terms.txt --directory dist/client
mise run repo:public:check -- --terms-file /private/terms.txt --commit <検査するコミットのSHA>
```

`--tracked` は作業ツリーでなく index 全体を検査するので、対象の変更を先にステージします。
`--commit` は指定コミットの全ファイルと、その SHA から作る隔離ビルドの配布物を検査します。
隔離ビルドには OS の基礎設定だけを引き継ぎ、資格情報や `NODE_OPTIONS` は渡しません。
依存の取得先へ直接接続できる環境が必要です。認証付きプロキシや独自 CA の設定は自動で引き継ぎません。
実データを含むファイルや履歴を公開しないでください。
架空の語で成功しても、実際の語の除去を証明しません。画像・符号化や圧縮された情報・コミットの作者とメッセージも別に確認します。
詳しい公開の境界は [設計書 8 章](docs/design/agents-realtime-db.md#8-public-にできる形にする) を参照してください。

## ライセンス

MIT（[LICENSE](LICENSE) を参照）。

ビルド時に client と Worker の配布依存から許諾文を自動収集し、両方の配布先に `THIRD_PARTY_LICENSES.txt` を生成します。
公開環境では `/THIRD_PARTY_LICENSES.txt` から認証なしで読めます。依存のライセンスや許諾文が見つからない場合、ビルドは失敗します。

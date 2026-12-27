# 設計: MCP・リアルタイム反映・D1・公開

## 1. 目的

人とエージェントが同じタスクを読み書きし、画面へリアルタイムで反映する。
データはリポジトリに含めず、各利用者が自分の環境へ配置する。

## 2. 構成

正本は Cloudflare D1。HTTP API・MCP・画面は共通の操作層を使い、Hub が書き込みを直列化する。
Python CLI は API を呼ぶ。YAML は移行・サンプル・テスト・退避だけに残す。
接続先は checkout ごとの明示設定とし、設定なしの YAML への自動切り替えはしない。

## 3. 引き継ぎの入口

### 3.1 各社の MCP への対応（公式情報）

- OpenAI: Responses API はリモートの MCP サーバーを `mcp` ツールとして呼べる（[OpenAI: MCP servers](https://developers.openai.com/api/docs/guides/tools-connectors-mcp)）。
- xAI（Grok）: 公式 SDK と Responses API でリモートの MCP ツールを使える（[xAI: Remote MCP Tools](https://docs.x.ai/developers/tools/remote-mcp)）。
- Anthropic（Claude）: Claude Code はローカルとリモートの MCP サーバーを使える（[Claude Code: MCP](https://code.claude.com/docs/en/mcp)）。
- Meta: 実行基盤の Llama Stack（現 OGX）は MCP ツールに対応している（[Llama Stack v0.1.5](https://github.com/ogx-ai/ogx/releases/tag/v0.1.5)）。個別の製品の対応は確かめられていないので、HTTP API と CLI の道も残す。

### 3.2 形

- Worker の `/mcp` に、Streamable HTTP の MCP サーバーを置く。Cloudflare の今の勧めは Agents SDK の `createMcpHandler`（`McpAgent` は非推奨で機能が凍結されている。[Remote MCP server](https://developers.cloudflare.com/agents/guides/remote-mcp-server/)、[McpAgent](https://developers.cloudflare.com/agents/api-reference/mcp-agent-api/)）。実装では、Agents SDK の `createMcpHandler` が包んでいる MCP の TypeScript SDK v2（`@modelcontextprotocol/server`）の `createMcpHandler` を直に使う。状態を持たない 1 要求 1 サーバーの形で、Agents SDK の大きな依存を持ち込まずに済むため。
- ツールは今の CLI のコマンドと 1 対 1 にする: `list_tasks`、`next_tasks`、`show_task`（`tree` で子孫も返す）、`add_task`、`set_status`、`block`、`depend`、`set_parent`、`link`、`set_phase`、`schedule`、`handoff`、`claim`、`gantt`、`edit_initiative`。
- 中身は 1 つの「操作」の層（TypeScript）にまとめ、MCP・HTTP API・画面が同じ検証を通る（DRY）。検証（依存と親子の循環、存在しない id、日付の範囲など）は今の `store.py` から移す。
- CLI（Python）は残し、HTTP API を呼ぶだけの薄いクライアントにする。
- AGENTS.md は「MCP がないときは CLI で」という手順として残す。

### 3.3 引き継ぎの項目

タスクに `handoff` を足す。人やエージェントが書く欄と、サーバーが入れる欄を分ける。

| 項目 | 書く人 | 中身 |
| --- | --- | --- |
| `handoff.context` | エージェント・人 | なぜやるか、ここまでに決めたこと（短く。長い話は notes） |
| `handoff.next_step` | エージェント・人 | 次の一手を 1 文で |
| `handoff.assignee` | `claim` で入る | 担当のエージェントか人 |
| `handoff.workspace` | エージェント・人 | repo、branch（任意で path） |
| `updated_by`・`updated_at` | サーバー | 認証した主体と時刻。自己申告は使わない |

- 主体は、認証した情報（6.2 のトークンや OAuth の利用者）から決め、`events` の `actor` にも入れる。
- `claim` は `assignee` が空のときだけ成功する。書き込みは `Hub` の待ち行列で 1 件ずつにする（4.1）ので、2 体が同時に取りに来ても片方だけが成功する。
- `next_tasks` は、`assignee` が空か自分のものだけを返す。

## 4. リアルタイム反映と書き込みの直列化

Workers は要求ごとに別の実行になり、つながっている画面の一覧を持てない。そこで Durable Object（`Hub`、1 つだけ）を置き、書き込みの入口と通知の出口を兼ねる。

### 4.1 書き込みの直列化

`Hub` が 1 つでも、それだけでは直列にならない。Durable Object の入力ゲートは、自分のストレージの読み書きを待つ間だけ次の要求を止める。D1 のような外への I/O を `await` している間は、別の要求が割り込む（[入力ゲートと出力ゲート](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/#understand-how-input-and-output-gates-work)）。D1 の `batch()` は書き込みをまとめて成功か失敗かにするが、その前に読んで検証した結果までは守らない（[D1 の Worker API](https://developers.cloudflare.com/d1/worker-api/d1-database/)）。

そこで `Hub` の中に、書き込み 1 件ずつの待ち行列（Promise をつないだ鎖）を明示的に持つ。

1. 操作を待ち行列に入れる。前の操作が「書き込みの完了」まで終わってから、次の操作を始める。
2. D1 から要るものを読む → 検証する（依存と親子の循環、存在しない id、`claim` なら `assignee` が空か）→ 版を確かめる。
3. `batch()` で、タスクの変更と `events` の追記を 1 回で書く。`batch()` は 1 つのトランザクションで、どれかの文がエラーになると全体が戻る（[batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)）。ただし `UPDATE ... WHERE version = ?` が 0 件に当たってもエラーにはならない（件数は戻り値の `meta.changes` に出るだけ。[戻り値](https://developers.cloudflare.com/d1/worker-api/return-object/)）。そのままだと、タスクは変わらず `events` だけが入りうる。そこで `batch()` の先頭に、版を確かめてエラーにする文（ガード）を置く:
   - 変える各タスクについて、`INSERT INTO write_guard(ok) SELECT CASE WHEN (SELECT version FROM tasks WHERE id = ?) = ? THEN 1 END`。`write_guard.ok` は `NOT NULL` なので、版が違えば（行が無くても）この文がエラーになり、タスクも `events` も変わらない。`write_guard` は書いた後に同じ `batch()` の中で消す。
   - 新しく作る行は、主キーの重複がエラーになるので、ガードは要らない。
4. 書けたら、つながっている画面へ「変わった task id と版」を送る。

やり直しで二重に書かないために、操作ごとに呼ぶ側が `op_id`（UUID）を付ける。`ops` 表に 1 行を同じ `batch()` で入れる。`ops` は `op_id`（主キー）、`actor`（認証した主体）、`request_hash`（操作の名前と引数を正規化した JSON の SHA-256）、`status`（`done` か `aborted`）、`result` を持つ（1 つの操作で `events` は何行にもなりうるので、`events` ではなく別の表にする）。

`Hub` は、認証と認可の後、版の検証より前に `ops` を引く。

1. 同じ `op_id` の行が無い: 普通に進める（上の手順 2〜4）。
2. 行があり、`actor` と `request_hash` が同じで `status = done`: 保存した `result` をそのまま成功として返す。版のガードには進まない（成功していた更新の応答だけを失い、元の版で再送されたときに、版の不一致で失敗させないため）。
3. 行があり、`actor` か `request_hash` が違う: 結果を返さずに断る（409）。ほかの主体の結果を漏らさず、別の内容を同じ `op_id` で書かせないため。
4. 行があり、`status = aborted`（4.2 の照合で中止と決めたもの）: 断る。呼ぶ側は新しい `op_id` で操作をやり直す。

`batch()` の中の `ops` の挿入は主キーなので、万一 1 を通った 2 つの同じ `op_id` が重なっても、後のものは全体が戻る。

- D1 へ書くのは `Hub` だけにする。ほかの道（API の Worker、MCP）は `Hub` を呼ぶ。テストで「`Hub` 以外のコードが書き込みの SQL を持たない」ことを確かめる。
- `Hub` が退去・再起動したときは、待ち行列にあった操作は失敗として返る。呼んだ側は同じ `op_id` でやり直す。実は書けていた操作は、上の 2 で前の結果が返る。
- 受け入れ条件:
  - 同じタスクへの `claim` を同時に 2 つ送ると、片方だけが成功する。
  - 「A が B に依存する」と「B が A に依存する」を同時に送ると、片方は循環として断られ、D1 に循環が残らない。
  - 同じ版を読んだ 2 つの更新を送ると、後のものは「ほかの誰かが先に変えた」で断られ、そのときタスクも `events` も変わらない。
  - 同じ `op_id` の作成を 2 回送ると、タスクも `events` も 1 件だけで、2 回目は 1 回目の結果を返す。
  - 成功した更新の応答を捨て、同じ `op_id` と元の版で再送すると、1 回目の結果が返り、タスクも `events` も 1 回分しか変わらない。
  - 同じ `op_id` で、別の主体や別の内容を送ると断られ、1 回目の結果は返らない。

### 4.2 保守のモード（書き込みを閉じる）

移行・切り戻し・Time Travel の前には、`Hub` が受け付けた書き込みを終わらせてから閉じる必要がある。Worker の秘密の値を変える方法は使わない（新しい版のデプロイになるだけで、`Hub` がすでに受け付けた操作の完了を待たない）。代わりに `Hub` 自身がモードを持つ。

待ち行列はメモリにあるので、再起動で消える。消えた中に「D1 へ送ったが結果を確かめていない書き込み」がありうる。そこで、書き込みの途中の状態も Durable Object のストレージに残す。

- 書き込みの前後の記録: `Hub` は `batch()` を送る前に、ストレージへ `inflight = op_id` を書き、結果を受けてから消す（Durable Object のストレージへの書き込みは、出力ゲートで確定してから次へ進む）。
- 照合: `inflight` が残っていたら（再起動した、または結果を受け取れなかった）、`ops` に `(op_id, status = aborted)` を入れてみる。
  - 入った: その書き込みはまだ確定していない。後から元の `batch()` が届いても、`ops` の主キーの重複で全体が戻るので、中止で確定する。
  - 主キーの重複で入らない: 元の `batch()` が確定していた（`done`）。
  - どちらでも結果が決まったら `inflight` を消す。照合が D1 の障害で終わらないうちは、次へ進まない。
- モードは 3 つで、ストレージに保存する: `open`（受け付ける）、`closing`（新しい書き込みを断り、待ち行列と `inflight` の片付けを待つ）、`closed`（待ち行列が空で、`inflight` が無い）。
- 保守の作業は、1 つずつにする。作業の始めに、作業する人が作業 ID（UUID）を決め、手元のファイルに控える。`Hub` はストレージに「いまの作業 ID」（`owner`）を持ち、作業が完了か中止で終わるまで、ほかの作業 ID の閉じる・開ける要求をすべて断る。

管理の API（管理者のみ。CLI は `roadmap admin maintenance close|open|release|status --work-id <id>`）:

- `POST /api/admin/maintenance/close {"work_id": w}`:
  - `owner` が空: `owner = w` にし、モードを `closing` にする。`Hub` は待ち行列が空になり、`inflight` の照合が終わった時点で `closed` にする。
  - `owner = w`（同じ作業の再送）: 何も変えず、今の状態を返す。応答を失ったときは、同じ `work_id` で送り直せばよい。
  - `owner` がほかの作業: 409 で断る。`owner` はそのまま。
- `POST /api/admin/maintenance/open {"work_id": w}`: `owner = w` のときだけ、モードを `open` にして `owner` を空にする（作業の完了）。ほかの `work_id` や `owner` が空のときは断る。ストレージに最後に終えた作業 ID とその結果を残しておき、同じ `work_id` で再送されたら、今のモードと `owner` を変えずに（その後に別の作業が閉じていても）その結果を返す。
- `POST /api/admin/maintenance/release {"work_id": w}`: `owner = w` のときだけ、`closed` のまま `owner` を空にする（開けずに作業を終える。切り戻しの後など）。
- `GET /api/admin/maintenance`: `mode`、`owner`、待ち行列の件数、`inflight` の有無、最後の `events` の id を返す。
- 作業 ID を失ったとき（作業する人の端末が壊れたなど）は、`status` で `owner` を見て、その作業が本当に止まっていると人が確かめた後に、`takeover {"from": 古い ID, "work_id": 新しい ID}` で引き継ぐ。`from` が今の `owner` と同じときだけ通り、`events` に記録する。普段の手順では使わない。
- 再起動の直後は、まずストレージのモード・`owner`・`inflight` を読む。`closing` か `inflight` があれば、照合を済ませるまで `closed` を返さない。`open` で `inflight` があれば、照合を済ませてから受け付けを再開する。

「止まった」と見なす条件: `status` が `mode = closed`、`owner` が自分の作業 ID、待ち行列 0、`inflight` 無し。`owner` が自分である間は、ほかの誰も開けられず、ほかの保守の作業も始められない（開けるのは自分の作業 ID の `open` だけ）。そのため、一度この条件を確かめれば、自分が開けるか `release` するまで止まったままである。移行・切り戻し・Time Travel は、作業の全体（データを壊す操作を含む）をこの作業 ID で占有したまま行う。

保守モードの受け入れ条件:

- `closing` の途中で `Hub` を再起動させても、`inflight` の照合が済むまで `closed` にならず、照合の後は書き込みが確定か中止のどちらかに決まっている（`ops` で確かめられる）。
- `inflight` の書き込みを中止と決めた後に、元の `batch()` を流しても、タスクも `events` も変わらない。
- 閉じる要求の応答を捨てても、同じ作業 ID で送り直すと同じ作業の状態が返り、`status` の `owner` で自分の作業と確かめられる。
- 作業 A が「止まった」を確かめた直後に、作業 B（または ID の無い要求）が開ける要求を送っても断られ、`Hub` は閉じたまま、`owner` は A のまま。
- 作業 A と B の閉じる要求が重なり、A の応答が失われても、`owner` は先に通った片方だけで、もう片方は 409 になる。A は送り直しで自分が `owner` かどうかを区別できる。
- A の `open` の応答を捨てて送り直しても成功として返り、そのあいだに B が閉じていれば B の `owner` は変わらない。

### 4.3 画面への通知

- 画面とは WebSocket でつなぎ、Hibernation API を使う。待っている間は課金されない（[Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)）。
- Durable Object は Workers の無料プランでも使える（SQLite のもの。[changelog](https://developers.cloudflare.com/changelog/post/2025-04-07-durable-objects-free-tier/)）。
- `/api/live` の WebSocket の認証は 6.3 の表に従う。切れたら画面が自動でつなぎ直し、つなぎ直したときは全体を取り直す（途中の通知を落としても追いつく）。
- 楽観的な排他: 画面やエージェントが「読んだ版」を付けて書き、版が違えば断る。人の画面で古い内容を上書きしないため。

## 5. データ（D1）

### 5.1 表

- `initiatives`（題名・目的の同時編集を見つける `version` を持つ）、`tasks`（今の YAML の項目、`handoff`、`version`、`parent_id`）
- `task_deps`（`task_id`, `depends_on`）、`task_links`、`task_relations`（duplicate_of・related）
- `notes`（YAML の短い `notes` 欄）、`tasks.notes_body`（今の `notes/<id>.md` の本文）。既存の API が `notes` 表を短いメモとして使うため、長い本文は別の列に保つ。
- `events`（追記だけ: `at`, `actor`, `op_id`, `task_id`, `op`, `before`, `after`）、`ops`（`op_id`, 結果。4.1）、`write_guard`（4.1）

子タスクの階層:

- 親は `tasks.parent_id`。何段でも入れ子にでき、別の取り組みのタスクも親にできる。
- 親の進み具合や期間は保存せず、読むたびに子から集計する。現在の実装は読み取ったモデルを反復処理でたどる。子を変えても親を直し忘れない。
- 循環・存在しない親・親子の間の依存は、書く前に検証で止める。

階層の操作と表示:

- 既存の `parent_id`、外部キーと索引を使い、追加 migration は要らない。深さに業務上の上限は設けない。画面の字下げは 6 段で止め、折りたたみはそれより深くても保持する。
- 兄弟はタスク番号の昇順。`show_task(tree: true)`、`GET /api/tasks/:id?tree=1`、CLI の `show --tree` は全子孫を深さ優先で返し、各行の `parent` から階層を復元できる。閉じた子と別取り組みの子も省かない。直接の子は `children` で返す。
- `add_task(parent)` で子を追加し、`set_parent` で子孫を保ったまま付け替える。`parent: null` で根に戻す。既存タスクの変更には読んだ `version` が必須。
- タスクの物理削除 API は設けない。親を完了・中止にしても子の状態と親子関係は変えない。D1 の外部キーも子のある親の削除を防ぐ。
- 状態は親子で独立して保存し、自動で閉じたり開いたりしない。進み具合は中止を除く末端から集計する。別取り組みの子は所属先の進み具合に数える。
- カードは同じ取り組みで開いている親子を折りたたみ表示する。閉じた親や別取り組みの親の子は所属先に表示し、詳細の「親」「子」のリンクで相互にたどれる。詳細からの子追加は親と同じ取り組みに作り、親の選択肢は別取り組みも含む。自分と子孫は候補に出さず、依存との循環は共通の操作層が検証する。
- 画面の保存後は全体を取り直す。応答が不明なときは同じ `op_id` と引数を再送し、二重追加を防ぐ。要求は利用者とともにタブの `sessionStorage` にタスクごとに保持し、詳細を閉じたりページを再読み込みしても復元する。別の利用者では再送しない。結果を一覧で確認済みなら保留を解除できる。タブを閉じると保持は終わるため、新しいタブでは先に保存された子を確認する。確定した失敗は理由を表示し、`write_failed`・`op_aborted` は新しい操作でやり直せるようにする。
- CLI の JSON は、YAML では派生した `stuck`・`ready`・`unmet_depends_on` を返す。API の `show --tree` は `show --version` と同じく API の応答を返し、`waits_on`・`unmet`・`version` を持つ。

利用者・トークン・セッションは、別の D1（`AUTH_DB`）に置く（5.3・6.2）。

archive は表を分けず、`status` で見分ける（今の archive/ はファイルが大きくならないための工夫で、DB では要らない）。

### 5.2 履歴と戻し方

- 誰がいつ何を変えたかは `events` に全部残る。画面の詳細で見られるようにする。
- 間違えて消したときなどは、D1 の Time Travel で過去の時点へ戻す。保持は無料プランで 7 日、有料で 30 日（[Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)）。
  - `wrangler d1 time-travel info <DB>` で今の bookmark を見る。
  - `wrangler d1 time-travel restore <DB> --timestamp=<UNIX 時刻>` で戻す。
  - 戻すときは、書き込みを止めてから戻し、戻した後を確かめる（手順は 5.3 の末尾）。
- 長く取っておく写しが要るときは、手で `wrangler d1 export <DB> --remote --output=...` を使う（[import と export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)）。出力はリポジトリの外に置く。
- 無料プランの上限は 1 DB 500 MB、1 日に読み 500 万行・書き 10 万行（[limits](https://developers.cloudflare.com/d1/platform/limits/)、[pricing](https://developers.cloudflare.com/d1/platform/pricing/)）。利用量はアカウント全体で確認する。

### 5.3 YAML からの移行（1 回だけ）

YAML は、初回の取り込み元と、手で出す `export` だけに使う。移行の時点で書ける入口は 2 つある: 今の CLI（YAML へ書く）と、本番の Worker（`Hub` 経由で D1 へ書く。画面・MCP・API）。両方を止めてから移し、確定の時点を 1 つに決める。

前提:

- 今の CLI は、保存のたびに `.roadmap.lock` の排他ロック（`flock`）を取り、ロックを取った後で停止の印（`.roadmap-freeze`）と、設定の向き先（`roadmap.toml` の `source = "yaml" | "api"`）を読み直す。印があれば書かない。
- このロック・停止印・設定は checkout 単位であり、別 worktree・独立した clone・別端末には伝わらない。移行担当は、全端末の全 clone・worktree と、CLI・エージェント・定期実行・直接編集などの書き込み入口を棚卸しする。端末と checkout の場所、実行する CLI の版、停止確認、切り替え確認、再開可否の台帳は git の外に置く。`git worktree list` だけでは独立した clone や別端末を列挙できないため、それぞれの管理者にも確認する。
- 連絡不能な端末や停止を確認できない入口があれば移行を進めない。旧版の CLI やロックを守らないスクリプトは停止し、移行完了後もそのまま再開しない。新たな入口の作成も移行完了まで止める。
- 本番の Worker の書き込みは、`Hub` の保守のモード（4.2）で閉じる。閉じている間、`Hub` は書き込みをすべて断り、読み取りだけを返す。

手順:

1. 作業 ID を決めて控え、その ID で `Hub` を閉じる（`roadmap admin maintenance close --work-id <id>`）。`status` で 4.2 の「止まった」と見なす条件を満たすまで待つ（応答を受け取れなければ、同じ作業 ID で送り直す。409 なら別の作業が動いているので、始めない）。この作業 ID は手順 9 まで持ち続ける。以後、画面・MCP・API からの書き込みは止まり、本番の D1 に書くのは移行の作業だけになる。この時の最後の `events` の id を記録する（取り込みの前なので、無いはず）。
2. 全入口を止める: 台帳にあるすべての端末・checkout でエージェント・定期実行・直接編集を止め、停止の印を置き、それぞれの `.roadmap.lock` の排他ロックを取る（進行中の保存が終わるのを待つことになる）。複数のロックを取る順序を担当者間でそろえ、すべてのロックを手順 7 まで持つ。停止・ロック取得を入口ごとに台帳へ記録し、未確認があれば取り込まない。Git フックだけで直接編集を止めたことにはしない。
3. 固定する: 全 checkout の未反映の変更を確認し、差異があれば取り込み元を決める前に統合する。取り込み元のコミットと、3 つのディレクトリの木のハッシュを記録し、すべての作業ツリーに未処理の差分がなく、全入口の停止が維持されていることを確かめる。
4. 取り込む: 手順 3 で固定したスナップショット（作業ツリーではない）から SQL を作り、空の本番 D1 へ流す（`wrangler d1 execute --remote --file`）。流す前に、対象の D1 の ID、表ごとの行数がすべて 0 であること、その時点の Time Travel の bookmark、`status`（閉鎖・占有・待機ゼロ・inflight なし）を記録する。流した後に終了コードと wrangler の出力と行数を記録する。この取り込みは `Hub` を通らないので、`status` では確定を判断できない。終了コードが 0 なら書き込みの確定、終了コードが 0 でなく出力に SQL の先頭の見張りの失敗（D1 の答え）があれば拒否の確定、それ以外（応答が切れたなど。行数が 0 のままでも）は結果不明とする。結果不明のときは何も消さずに手順 5 で比べ、一致すれば進み、違えば止めてオーナーに判断を仰ぐ。SQL と書き出しは、リポジトリの外の作業用のディレクトリに置く（8.1）。
5. 比べる: D1 から今と同じ形の YAML を書き出し、固定したスナップショットと正規化して比べる。取り組みとタスクの id、全項目、親子・依存・関連、notes の本文を見る。違えば、書き込みが確定していたときは手順 8 の「確定の前」で戻し、結果不明だったときは止めてオーナーに判断を仰ぐ。
6. 確定の前に、もう一度確かめる: 作業ツリーに差分がなく、HEAD と木のハッシュが手順 3 と同じこと。
7. 確定する（この順で）:
   1. 全入口の停止とロックを維持したまま、再開するすべての checkout の `roadmap.toml` を同じ本番の `api_url` と `source = "api"` に書き換える（`os.replace`）。各端末でロックと停止印を守る版の CLI、キーチェーンのトークン、設定の読み直しと本番 API の読み取りを確認し、台帳へ記録する。再開しない入口は実行元のサービスや端末も停止したままにする。切り替え未確認の入口があれば `Hub` を開けない。
   2. 台帳の全入口について「API への切り替え確認済み」または「再開禁止のまま停止確認済み」であり、古い YAML への書き込みがなく、手順 6 の固定状態が保たれていることを確認する。その後、手順 1 の作業 ID で `Hub` を開ける（`roadmap admin maintenance open --work-id <id>`）。**これを確定の時点とする。** 以後、再開する入口の書き込み先は D1 になる。開ける要求の応答を受け取れなかったときは、同じ作業 ID で送り直す（すでに開いていれば成功として返る）。
   3. 切り替え確認済みの入口だけ停止の印を消してロックを放し、エージェントや定期実行を再開する。未確認・再開禁止の入口は再開しない。後で接続する端末や新しい clone・worktree も、設定と CLI の版とトークンを確認して API を読めるまでは書き込みを許可しない。設定なしの YAML へのフォールバックを移行後の再開手順に使わない。
8. 失敗したとき:
   - 確定の前（手順 7.2 より前）: まず `status` で 4.2 の「止まった」と見なす条件（`owner` が手順 1 の作業 ID）を満たし、最後の `events` の id が手順 1 で記録したものから変わっていない（取り込みの作業のほかに書き込みが入っていない）ことを確かめる。確かめられるまで D1 に手を付けない（書き込みを受け付けた可能性が残るため）。手順 4 で拒否が確定したときは、D1 には何もしない。結果不明のときは戻さずに止め、オーナーに判断を仰ぐ。書き込みが確定したときだけ、表を `DELETE` で空にするのではなく、手順 4 で記録した bookmark へ Time Travel で戻す。戻すのは、D1 の ID が記録と同じで、取り込みの前の行数がすべて 0 で、`status` が閉鎖・占有・待機ゼロ・inflight なしで、最後の `events` の id が変わっていないときだけ。どれかを確かめられなければ止めてオーナーに判断を仰ぐ。その後、切り替えた全 checkout の `roadmap.toml` を `source = "yaml"` に戻す。台帳で再開を確認した入口だけ停止の印を消してロックを放し、未確認の入口は停止したままにする。`Hub` は `release` で閉じたまま作業を終える。正本は YAML のまま。
   - 確定の後: 下の「切り戻し」で戻す。
9. 片付ける: 確定の後、データのファイルをリポジトリから消す（8 章）。

切り戻し（D1 から YAML へ戻す）:

1. 作業 ID を決めて `Hub` を閉じ、4.2 の「止まった」と見なす条件を確かめる（手順 1 と同じ）。作業が終わるまで、この作業 ID で占有する。
2. `wrangler d1 time-travel info` で、この時点の bookmark を記録する。
3. D1 を YAML に書き出し、書き出した YAML と D1 を手順 5 と同じ方法で比べる。違えば中止して D1 のまま止めておく。
4. 全端末・checkout の書き込み入口を再び停止確認してロックを取り、再開する全 checkout の `roadmap.toml` を `source = "yaml"` に戻す。比較済みの同じ YAML を配布してコミットし、全入口の切り替えと未処理の差分がないことを台帳で確認してから、確認済みの入口だけ停止印を消してロックを放し、CLI の書き込みを再開する。未確認の入口は停止したままにする。`Hub` は `release` で閉じたまま作業を終える（正本はもう D1 ではない）。
5. D1 は消さずに残す。`events`（履歴）は YAML へ移せないためで、YAML の側で正本を続けると決めるまで、少なくとも Time Travel の保持期間より長く残す。`handoff` はタスクの項目として YAML のスキーマにも足し、書き出しで失わないようにする。

Time Travel で戻すとき（間違えて消したときなど）:

1. 作業 ID を決めて `Hub` を閉じ、4.2 の「止まった」と見なす条件を確かめる（手順 1 と同じ）。作業が終わるまで、この作業 ID で占有する。
2. `wrangler d1 time-travel info` で、戻す前の bookmark を記録する（戻しをやり直せるように）。
3. `wrangler d1 time-travel restore <DB> --timestamp=<UNIX 時刻>` で戻す。Time Travel は DB 全体を戻す。
4. 戻した後に確かめる: 件数、親子と依存の検証（循環がない）、`events` の末尾の時刻が戻した時点より前であること。
5. 同じ作業 ID で `Hub` を開ける。

認証のデータ（利用者、トークン、セッション）は、データとは別の D1（`AUTH_DB`）に置く。データの D1 を Time Travel で戻しても、失効させたトークンが生き返ったり、新しく発行したトークンが消えたりしないようにするため。

## 6. 置き場所と認証

### 6.1 構成

1 つの Worker に次を載せる。

| 道 | 中身 |
| --- | --- |
| `/`（静的アセット） | React の画面。`not_found_handling: "single-page-application"` で、知らない道は `index.html` を返す（[SPA](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/)） |
| `/api/*` | HTTP API（JSON） |
| `/api/live` | WebSocket。`Hub` へ渡す |
| `/mcp` | MCP サーバー |
| `/login`・`/logout`・`/oauth/callback` | 画面のサインイン（GitHub） |
| `/authorize`・`/token`・`/register` | MCP の OAuth（workers-oauth-provider） |
| `/.well-known/oauth-authorization-server`・`/.well-known/oauth-protected-resource` | MCP の認可の発見のためのメタデータ（[MCP の認可](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#protected-resource-metadata-discovery-requirements)） |

SPA の設定では `run_worker_first: true` とし、HTTP の転送とセキュリティヘッダーを静的アセットにも適用する。Worker は `worker/routes.ts` の画面以外の道（`/api/*`、`/mcp`、`/mcp/*`、`/login`、`/logout`、`/oauth/*`、`/authorize`、`/token`、`/register`、`/.well-known/*`）をアプリと OAuthProvider に渡し、それ以外を `ASSETS.fetch` に渡す。この一覧のどれにも SPA の `index.html` が返らないことをテストする。

静的アセットも Worker の要求数に数えられる。無料枠の上限に達すると画面の配信も 429 になり、アセットだけの配信には戻らない（[Cloudflare の制限](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)）。ゾーン全体を変えずにすべての HTTP を転送するため、この配信順序を使う。

### 6.2 認証

各利用者が自分の環境に構築できるよう、外部の設定（Cloudflare Access など）がなくてもアクセスを制限できる形にする。

- 利用者の識別は GitHub のサインイン（GitHub App）でする。コールバックで受けたアクセストークンで GitHub の `GET /user` を呼び、そのログイン名と数値の id を得る（[GitHub App の Login with GitHub](https://docs.github.com/en/apps/creating-github-apps/writing-code-for-a-github-app/building-a-login-with-github-button-with-a-github-app)）。OAuth App と同じ認可コード・PKCE の流れで、トークンは識別に一度使って捨てる。
- 許可するのは、`ALLOWED_GITHUB_LOGINS`（カンマ区切り。Worker の秘密の値）にある人だけ。値が無い・空なら、誰もサインインできない。許可の判定は、サインインの時だけでなく、要求ごとにも行う（一覧から外した人のセッションとトークンも、その時点で使えなくする）。
- ログイン名は改名で別の人のものになりうるので、許可と管理者の判定は GitHub の数値の id でする（[ユーザー名の変更](https://docs.github.com/en/account-and-profile/concepts/username-changes)）。一覧の各項目は `login:id` で、名前は見分けのための札。id の無い項目・形の違う項目・空の項目が 1 つでもあれば、設定の誤りとして誰も入れない（読み飛ばすと、次の人が管理者に繰り上がるなど、誤りで権限が変わるため）。
- 画面と MCP は同じ判定を通る。MCP の OAuth（workers-oauth-provider）の同意の画面も、GitHub でサインインさせ、同じ一覧で判定してからトークンを出す（[MCP の認可](https://developers.cloudflare.com/agents/model-context-protocol/authorization/)、[workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider)）。workers-oauth-provider は KV（`OAUTH_KV`）を使う。
- 利用者・トークン・セッションは、データとは別の D1（`AUTH_DB`）に置く（5.3）。トークンとセッションは、DB にはハッシュだけを置く。

### 6.3 認可（道ごとに、どの証明を受け付けるか）

証明は 3 種類で、道ごとに受け付けるものを決め、混ぜない。

- Cookie: 画面のセッション（`HttpOnly`・`Secure`・`SameSite=Lax`）。
- MCP のトークン: workers-oauth-provider が出したアクセストークン。
- 個人用のトークン: 画面で発行する、CLI と OAuth を扱えないエージェント用のもの。`Authorization: Bearer` で送る。URL のクエリには載せない。

どれも「読むだけ」か「読み書き」の権限を持つ。サンプルの投入と、トークンの発行・失効は管理者（`ALLOWED_GITHUB_LOGINS` の最初の人）の読み書きに限る。

| 道 | 受け付ける証明 | 読むだけの権限で | 追加の検証 |
| --- | --- | --- | --- |
| `GET /api/*` | Cookie または個人用のトークン | 通る | Cookie なら、`Origin` が付いていれば自分のオリジンと一致すること |
| `POST`・`PATCH`・`DELETE /api/*` | Cookie または個人用のトークン（読み書き） | 403 | Cookie なら、CSRF トークンのヘッダーと、`Origin` が自分のオリジンと一致すること（無い・`null` は拒否） |
| `POST /api/sample`・`/api/tokens` | Cookie（管理者の読み書き） | 403 | 同上 |
| `GET /api/live`（WebSocket） | Cookie | 通る（通知を受けるだけ） | Upgrade ごとに、セッションと `Origin`（自分のオリジンと一致）を確かめる。`Hub` はソケットごとにセッションの期限を持ち、期限切れ・失効・一覧から外れたときに閉じる |
| `/mcp` | MCP のトークン | 読むツールだけ通る。書くツールは断る | `Origin` が付いていれば自分のオリジンと一致すること（MCP の仕様） |
| `/login`・`/oauth/*`・`/authorize`・`/token`・`/register`・`/.well-known/*` | なし（ここで証明を作る） | — | OAuth の `state` と PKCE |

Cloudflare Access を前に足すとき（任意の追加の認証）:

- Access の対象は画面の道（`/`、`/api/*`、`/api/live`、`/login`、`/logout`、`/oauth/*`）にする。Worker は Access の JWT（`Cf-Access-Jwt-Assertion`）も検証する（[Access の JWT の検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)）。
- MCP の道（`/mcp`、`/authorize`、`/token`、`/register`、`/.well-known/*`）は Access の対象から外す（Bypass）。MCP のクライアントは Access の対話の画面を通れず、発見のメタデータも取れなくなるため。これらはアプリの OAuth で守られる。
- CLI は `/api/*` を使うので、Access の Service Token（`CF-Access-Client-Id`・`CF-Access-Client-Secret` のヘッダー）を足して通す。アプリの個人用のトークンの検証はそのまま残す。

## 7. 秘密の値

Worker の必須の秘密値は GITHUB_CLIENT_ID・GITHUB_CLIENT_SECRET・COOKIE_SECRET・ALLOWED_GITHUB_LOGINS。
開発は git 管理外の .dev.vars、本番は Worker の秘密値を使う。
CLI の個人用トークンは AUTH_DB にハッシュだけを保存し、macOS のクライアントはキーチェーンに保管する。
配置用の資格情報や秘密値の保管方法は利用者が選ぶ。実際の値をリポジトリに入れない。
必要な入力は [README](../../README.md)、任意の同期は [運用手順](../runbooks/maintenance.md) を参照する。

## 8. Public にできる形にする

### 8.1 決まり

- リポジトリにはアプリのコードだけを置く。個人の取り組みのデータ、個人名、アカウント固有の値（Cloudflare のアカウント ID、D1 の database_id、ドメイン、GitHub のログイン名）をコードに入れない。
- 設定は環境変数か、git の外の設定ファイルで渡す。`wrangler.jsonc` には資源の名前だけを書き、ID は書かない。D1 は `database_id` を省くと `wrangler deploy` が作る（[wrangler の設定](https://developers.cloudflare.com/workers/wrangler/configuration/)）。
- 動作確認には、架空のサンプルデータ（`sample/`）を使う。テストもこれを使う。
- 実データから作ったもの（移行用の SQL、D1 の書き出し・ダンプ、D1 の複製）は、リポジトリの外の作業用のディレクトリに置く。リポジトリの `.gitignore` にも書き出し先（`export/`）を入れ、ビルドの対象（Vite の入力、静的アセットのディレクトリ）にも含めない。
- 表の作りの SQL（マイグレーション）は、レビューしたものをリポジトリに置く。データの D1 は `migrations/data/`、認証の D1 は `migrations/auth/` に分け、wrangler の設定でバインディングごとに `migrations_dir` を指定する（[D1 Migrations](https://developers.cloudflare.com/d1/reference/migrations/)）。マイグレーションには表の作りだけを書き、データの `INSERT` は書かない（サンプルは `sample/` に分ける）。
- 秘密の値と個人の情報が入っていないかを、lefthook のフックで確かめる（gitleaks と、公開する人が決めた語の一覧での grep）。
  - 一覧は git 管理外の UTF-8 のファイル（1 行 1 語、空行・コメントなし）に置き、`ROADMAP_PRIVATE_TERMS_FILE` でパスを渡す。中身は変更や配布物を公開する人が、自分の環境に合わせて決める。仕組みは架空の語で検証し、全ファイルと配布物の公開検査では実際の一覧を必須入力にする。
  - `scripts/check_public.py --staged` をフックから呼び、index の内容を検査する。一覧がない場合は未設定を通知し、gitleaks だけを実行する。変更を公開する前は `--tracked` で index 全体、ビルド後は `--directory dist/client` で静的アセットを検査する。この 2 つは一覧が未設定・空・読めなければ失敗する。検出した本文や個人のファイル名は出力しない。

### 8.2 初回公開の設計記録

実データを含んだことのある履歴を公開しないため、初回公開には次の方式を採用する方針とした。
これは設計時の記録であり、公開作業の完了を示すものではない。
利用者が自分の変更を公開する際の検査は、8.1 と [README](../../README.md#公開前の検査) を参照する。

1. API（D1）への移行と、正本が API であることの確認を前提とした。
2. データのファイルを git から消し、開発とテストを架空の sample/ だけで動かす方針とした。
   コード・文書・テスト・例・スクリプト・画像・infra・設定の個人の値も、削除または設定値への置き換えの対象とした。
   新しい checkout は接続先の設定なしで読み書きを始めない設計とした。
3. 整理したコードをマージした後、実データのない新しい場所で、確認した木だけから履歴 1 コミットを作る方針とした。
   未追跡ファイル・無視ファイル・ビルドの残りは持ち込まない方針とした。
4. 公開用コミット全体と同じ SHA の隔離ビルドを、実際の語の一覧と gitleaks で検査することを条件とした。
   マイグレーションには表の定義だけがあり、実データ・ダンプ・秘密値がないことも確認の条件とした。
   本番ビルドではソースマップを出さず、出す場合は同じ検査の対象とする方針とした。
   sample/ の架空データは例外として明示し、画像とコミットの作者・メッセージは別途確認の対象とした。
5. 古い履歴を持つリポジトリは非公開のまま保持し、新しい公開リポジトリと分離する方針とした。
6. 公開先を作る前に全端末・エージェント・定期実行・サービスの push 先を確認し、旧データを送る経路を停止することを条件とした。
   URL の転送、pushurl、pushRemote、pushDefault、insteadOf、pushInsteadOf も確認の対象とした。
   書き込み経路を確かめられない場合は同じ名前を再利用しない方針とした。
7. 新しい公開リポジトリには、確認した最初の 1 コミットの main だけを専用 checkout から送る方針とした。
   古いブランチ・タグ・PR の履歴は持ち込まない方針とした。

コードの整理とリポジトリの管理作業は分け、改名・可視性変更・新規作成・archive は管理者が別途判断する方針とした。
ライセンスは MIT とする（[LICENSE](../../LICENSE) を参照）。

## 9. 画面

React と TypeScript の画面でカード・一覧・ガントを表示する。
全体は GET /api/board、更新の通知は /api/live を使う。
実データを画像へ含めず、sample/ の架空データで説明と検証を行う。

## 10. デプロイ

[README](../../README.md) に初回の手順と公式資料をまとめる。
ボタンの資源作成は公式仕様と実機確認を区別し、この構成での実機配置は未確認とする。
任意の Terraform は [infra](../../infra/README.md)、
移行と復旧は [運用手順](../runbooks/maintenance.md) を参照する。

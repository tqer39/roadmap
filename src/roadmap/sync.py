"""作業の Item と GitHub の PR を roadmap へ写す（一方向）。

Item を管理するツールの CLI と GitHub は読むだけ。対応の印はタスクの notes に書く。notes を変えるのは同期だけなので、
手元に対応表を持たなくても、どの端末からでも同じタスクを見つけられる。
一度決めた対応は印だけで決まり、後からリンクが増減しても変わらない。
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import subprocess
import tomllib
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

from .store import CLOSED, SLUG_RE, configuration, write_lock

DEFAULT_CONFIG = "~/.config/roadmap/sync.toml"
LOCK = "~/.local/state/roadmap/sync.lock"
MARK_RE = re.compile(r"^同期元: (item|github-pr):(\S+)$", re.MULTILINE)
# PR だけのタスクを、同じ PR を持つ Item のタスクへ統合した印。以後は動かさない。
MERGED_RE = re.compile(r"^統合先: item:\S+$", re.MULTILINE)
PR_LINE_RE = re.compile(r"^GitHub PR (\S+#\d+)$", re.MULTILINE)
PR_URL_RE = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)(?:[/?#]|$)")
PR_REF_RE = re.compile(r"[\w.-]+/[\w.-]+#\d+")
# この前置きのある待ちの理由だけを同期が変える。人が書いた理由は残す。
REASON = "同期: "
REASON_MAX = 200
# PR が Item に紐づくまでの間に、PR だけのタスクを作らないための猶予。
PR_GRACE_SECONDS = 24 * 60 * 60
# 終わった PR を探す期間の上限。completed_since が古くなっても、毎回の読み取りを増やさない。
FINISHED_PR_DAYS = 30

ITEM_STATUS = {
    "planned": "todo",
    "in_progress": "in_progress",
    "waiting": "in_progress",
    "needs_you": "in_progress",
    "done": "done",
    "canceled": "canceled",
}
OPEN_PRS = """query($login:String!,$cursor:String){repositoryOwner(login:$login){
repositories(first:50,after:$cursor,ownerAffiliations:OWNER){pageInfo{hasNextPage endCursor}
nodes{nameWithOwner isArchived pullRequests(states:OPEN,first:100){pageInfo{hasNextPage}
nodes{id number title url isDraft state createdAt closedAt author{__typename}}}}}}}"""
PRS_BY_ID = """query($ids:[ID!]!){nodes(ids:$ids){... on PullRequest{
id number title url isDraft state createdAt closedAt author{__typename}
repository{nameWithOwner}}}}"""
FINISHED_PRS = """query($q:String!,$cursor:String){search(type:ISSUE,query:$q,first:100,after:$cursor){
issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{
id number title url isDraft state createdAt closedAt author{__typename}
repository{nameWithOwner}}}}}"""


class ReadError(Exception):
    """読み取りの失敗。読めなかったものを「無い」と扱わないために、空の結果と区別する。"""


# --- 設定 ---


@dataclass
class Settings:
    item_command: list[str]
    owners: list[str]
    unclassified: str
    since: date
    completed_since: float | None
    exclude_bots: set[str]
    exclude_repos: set[str]
    routes: list[dict]


ROUTE_KEYS = ("repos", "bots", "chats", "titles")


def load_settings(path: Path) -> Settings:
    def strings(table: dict, key: str) -> list[str]:
        value = table.get(key, [])
        if not isinstance(value, list) or not all(isinstance(x, str) and x for x in value):
            raise SystemExit(f"同期の設定: {key} は空でない文字列の配列にしてください")
        return value

    try:
        raw = tomllib.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as e:
        raise SystemExit(
            f"同期の設定がありません: {path}\nsample/sync.example.toml を写して作ってください"
        ) from e
    except (OSError, ValueError) as e:
        raise SystemExit(f"同期の設定を読めません: {path}") from e
    known = {
        "item_command",
        "owners",
        "unclassified",
        "since",
        "exclude_bots",
        "exclude_repos",
        "routes",
    }
    known.add("completed_since")
    if extra := raw.keys() - known:
        raise SystemExit(f"同期の設定に知らない項目があります: {', '.join(sorted(extra))}")
    item_command = strings(raw, "item_command")
    if not item_command:
        raise SystemExit("同期の設定: item_command に Item を読むコマンドを指定してください")
    owners = strings(raw, "owners")
    if not owners:
        raise SystemExit("同期の設定: owners に GitHub の持ち主を指定してください")
    # datetime は date の派生なので、型そのものを比べる。
    if type(raw.get("since")) is not date:
        raise SystemExit("同期の設定: since は 2027-01-01 の形の日付にしてください")
    completed_since = raw.get("completed_since")
    if completed_since is not None:
        if type(completed_since) is date:
            completed_since = datetime.combine(completed_since, datetime.min.time())
        if not isinstance(completed_since, datetime):
            raise SystemExit("同期の設定: completed_since は日付か日時にしてください")
        completed_since = completed_since.timestamp()
    routes = raw.get("routes", [])
    if not isinstance(routes, list) or not all(isinstance(r, dict) for r in routes):
        raise SystemExit("同期の設定: [[routes]] の形が違います")
    parsed = []
    for route in routes:
        if route.keys() - {"initiative", *ROUTE_KEYS}:
            raise SystemExit("同期の設定: [[routes]] に知らない項目があります")
        rule = {key: strings(route, key) for key in ROUTE_KEYS}
        if not any(rule.values()):
            raise SystemExit("同期の設定: [[routes]] には条件が 1 つ以上要ります")
        rule["repos"] = [x.lower() for x in rule["repos"]]
        parsed.append({"initiative": route.get("initiative"), **rule})
    unclassified = raw.get("unclassified", "unclassified")
    for slug in [unclassified, *(r["initiative"] for r in parsed)]:
        if not isinstance(slug, str) or not SLUG_RE.match(slug):
            raise SystemExit("同期の設定: 取り組みは小文字英数字とハイフンの ID にしてください")
    return Settings(
        item_command=item_command,
        owners=owners,
        unclassified=unclassified,
        since=raw["since"],
        completed_since=completed_since,
        exclude_bots=set(strings(raw, "exclude_bots")),
        exclude_repos={x.lower() for x in strings(raw, "exclude_repos")},
        routes=parsed,
    )


# --- 読み取り ---


@dataclass
class Pr:
    id: str
    ref: str  # owner/repo#番号（小文字）
    url: str
    title: str
    state: str  # OPEN / MERGED / CLOSED
    draft: bool
    created: float
    closed: float | None
    bot: bool


@dataclass
class Item:
    uid: str
    number: int
    bot_id: str
    bot: str
    chat_id: str
    chat: str
    title: str
    status: str
    reason: str | None
    closed: float | None
    prs: dict[str, str]  # 小文字の ref → URL


@dataclass
class Source:
    items: list[Item] = field(default_factory=list)
    open_prs: dict[str, Pr] = field(default_factory=dict)
    finished_prs: dict[str, Pr] = field(default_factory=dict)
    items_ok: bool = True
    prs_ok: bool = True
    errors: list[str] = field(default_factory=list)


def run_json(command: list[str]) -> dict:
    """読み取りの命令を実行する。本文には個人の情報があるので、失敗の文に出力を載せない。"""
    name = " ".join(command[:4])
    try:
        result = subprocess.run(command, capture_output=True, text=True, check=False, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise ReadError(f"{name} を実行できません（{type(e).__name__}）") from e
    try:
        data = json.loads(result.stdout)
    except ValueError as e:
        raise ReadError(f"{name} の応答を読めません（終了コード {result.returncode}）") from e
    if not isinstance(data, dict):
        raise ReadError(f"{name} の応答の形が違います")
    return data


def read_items(command: list[str], *args: str) -> dict:
    data = run_json([*command, *args, "--json"])
    if data.get("ok") is not True or not isinstance(data.get("result"), dict):
        raise ReadError(f"Item のコマンド（{' '.join(args[:2])}）が失敗しました")
    return data["result"]


def parse_item(raw: dict) -> Item:
    prs = {}
    for link in raw["links"]:
        # PR は Item に直接付くほか、worker の作業（dispatch）にも付く。
        refs = [link["ref"]] if link["kind"] == "pr" else []
        if link.get("pr"):
            refs.append(link["pr"]["ref"])
        for ref in refs:
            ref = ref.removeprefix("pr:")
            if not PR_REF_RE.fullmatch(ref):
                raise ValueError("PR の参照の形が違います")
            prs.setdefault(ref.lower(), "https://github.com/" + ref.replace("#", "/pull/"))
    status = raw["status"]
    if status not in ITEM_STATUS:
        raise ValueError(f"知らない状態です: {status}")
    reason = None
    if status == "waiting":
        reason = (raw.get("wait") or {}).get("text") or "外部の待ち"
    elif status == "needs_you":
        # question.text は経緯を含む長文なので、決めてほしいことだけを写す。
        decisions = (raw.get("question") or {}).get("decisions") or []
        asked = " / ".join(d["question"] for d in decisions if d.get("question"))
        reason = "返事待ち" + (f": {asked}" if asked else "")
    if reason:
        reason = REASON + " ".join(reason.split())
        if len(reason) > REASON_MAX:
            reason = reason[: REASON_MAX - 1] + "…"
    title = " ".join(raw["title"].split())
    if not raw["uid"] or not title:
        raise ValueError("uid か題名が空です")
    closed = raw["closedAt"]
    return Item(
        uid=raw["uid"],
        number=raw["number"],
        bot_id=raw["owner"]["botId"],
        bot=raw["owner"]["name"],
        chat_id=raw["chat"]["id"],
        chat=raw["chat"].get("title") or "",
        title=title,
        status=status,
        reason=reason,
        closed=closed / 1000 if closed else None,
        prs=prs,
    )


def read_bot(command: list[str], bot_id: str) -> tuple[list[Item], list[str]]:
    rows: dict[str, dict] = {}
    cursor: list[str] = []
    seen = set()
    while True:
        page = read_items(
            command, "item", "list", "--bot", bot_id, "--all", "--limit", "100", *cursor
        )
        try:
            rows.update({x["uid"]: x for x in page["items"]})
            total = sum(page["counts"].values())
        except (AttributeError, KeyError, TypeError) as e:
            raise ReadError("Item の一覧の形が違います") from e
        following = page.get("nextCursor")
        if not following:
            break
        if following in seen:
            raise ReadError("Item の一覧の続きを読めません")
        seen.add(following)
        cursor = ["--cursor", following]
    errors = []
    if len(rows) != total:
        # 読む間に更新された Item はページの境目からこぼれる。次の実行で読める。
        errors.append(f"Item を {total} 件中 {len(rows)} 件しか読めませんでした")
    items = []
    for row in rows.values():
        try:
            items.append(parse_item(row))
        except (AttributeError, KeyError, TypeError, ValueError) as e:
            errors.append(f"Item #{row.get('number')} を読めません（{type(e).__name__}: {e}）")
    return items, errors


def graphql(query: str, *variables: str, partial: bool = False) -> dict:
    data = run_json(["gh", "api", "graphql", "-f", f"query={query}", *variables])
    # 一覧の一部だけが返ったときに、残りの PR を「無い」と扱わない。
    if not isinstance(data.get("data"), dict) or (data.get("errors") and not partial):
        raise ReadError("GitHub の PR を読めません")
    return data["data"]


def parse_pr(raw: dict, repo: str) -> Pr:
    author = raw["author"]
    closed = raw["closedAt"]
    return Pr(
        id=raw["id"],
        ref=f"{repo}#{raw['number']}".lower(),
        url=raw["url"],
        title=" ".join(raw["title"].split()) or raw["url"],
        state=raw["state"],
        draft=raw["isDraft"],
        created=datetime.fromisoformat(raw["createdAt"]).timestamp(),
        closed=datetime.fromisoformat(closed).timestamp() if closed else None,
        # 消えたアプリの PR は author が null になる。人の PR と確かめられないので写さない。
        bot=author is None or author["__typename"] != "User",
    )


def read_open_prs(owner: str) -> list[Pr]:
    prs = []
    cursor: list[str] = []
    while True:
        data = graphql(OPEN_PRS, "-f", f"login={owner}", *cursor)
        try:
            page = data["repositoryOwner"]["repositories"]
            for repo in page["nodes"]:
                if repo["pullRequests"]["pageInfo"]["hasNextPage"]:
                    raise ReadError("開いている PR が 100 件を超えるリポジトリがあります")
                if not repo["isArchived"]:
                    prs += [
                        parse_pr(x, repo["nameWithOwner"]) for x in repo["pullRequests"]["nodes"]
                    ]
            info = page["pageInfo"]
        except (KeyError, TypeError, ValueError) as e:
            raise ReadError("GitHub の PR の一覧の形が違います") from e
        if not info["hasNextPage"]:
            return prs
        cursor = ["-f", f"cursor={info['endCursor']}"]


def read_finished_prs(owner: str, since: float) -> list[Pr]:
    """since 以降に merge・close された PR。開いている間に見られなかったものを拾う。"""
    start = datetime.fromtimestamp(since, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    query = f"is:pr is:closed archived:false user:{owner} closed:>={start}"
    prs = []
    cursor: list[str] = []
    while True:
        page = graphql(FINISHED_PRS, "-f", f"q={query}", *cursor)
        try:
            page = page["search"]
            if page["issueCount"] > 1000:
                raise ReadError(
                    "終わった PR が検索の上限 1000 件を超えます。completed_since を進めてください"
                )
            prs += [parse_pr(x, x["repository"]["nameWithOwner"]) for x in page["nodes"]]
            info = page["pageInfo"]
        except (KeyError, TypeError, ValueError) as e:
            raise ReadError("GitHub の終わった PR の一覧の形が違います") from e
        if not info["hasNextPage"]:
            return prs
        cursor = ["-f", f"cursor={info['endCursor']}"]


def read_prs_by_id(ids: list[str]) -> dict[str, Pr]:
    """同期済みの PR の今の状態。読めない PR は結果に入れない。"""
    found = {}
    for start in range(0, len(ids), 100):
        variables = [x for i in ids[start : start + 100] for x in ("-f", f"ids[]={i}")]
        data = graphql(PRS_BY_ID, *variables, partial=True)
        try:
            for node in data["nodes"]:
                if node:
                    pr = parse_pr(node, node["repository"]["nameWithOwner"])
                    found[pr.id] = pr
        except (KeyError, TypeError, ValueError) as e:
            raise ReadError("GitHub の PR の形が違います") from e
    return found


def read_source(settings: Settings) -> Source:
    src = Source()
    try:
        listing = read_items(settings.item_command, "list")
        bots = [(b["id"], b["name"]) for b in listing["bots"]]
        if listing.get("unreachable"):
            src.items_ok = False
            src.errors.append(f"届かないボットの接続先が {len(listing['unreachable'])} 件あります")
    except (ReadError, KeyError, TypeError) as e:
        bots = []
        src.items_ok = False
        src.errors.append(f"ボットの一覧を読めません: {e}")
    for bot_id, name in bots:
        if {bot_id, name} & settings.exclude_bots:
            continue
        try:
            items, errors = read_bot(settings.item_command, bot_id)
        except ReadError as e:
            items, errors = [], [str(e)]
        src.items += items
        if errors:
            src.items_ok = False
            src.errors += [f"{name}: {e}" for e in errors]
    try:
        for owner in settings.owners:
            src.open_prs.update({pr.ref: pr for pr in read_open_prs(owner)})
            if settings.completed_since is not None:
                oldest = (datetime.now() - timedelta(days=FINISHED_PR_DAYS)).timestamp()
                finished = read_finished_prs(owner, max(settings.completed_since, oldest))
                src.finished_prs.update({pr.ref: pr for pr in finished})
    except ReadError as e:
        src.prs_ok = False
        src.errors.append(str(e))
    return src


# --- 計画（読んだものから、足すものと変えるものを決める。外へは何もしない） ---


@dataclass
class Plan:
    adds: list[dict] = field(default_factory=list)
    changes: list[dict] = field(default_factory=list)
    skipped: dict[str, int] = field(default_factory=dict)
    matched: list[dict] = field(default_factory=list)  # 手書きのタスクがあるので写さないもの
    errors: list[str] = field(default_factory=list)
    unchanged: int = 0

    def skip(self, why: str) -> None:
        self.skipped[why] = self.skipped.get(why, 0) + 1


def marks(task: dict) -> list[tuple[str, str]]:
    return MARK_RE.findall(task.get("notes") or "")


def mark(task: dict) -> tuple[str, str] | None:
    """タスクの同期元。Item が引き継いだタスクには両方の印があり、Item を優先する。"""
    found = marks(task)
    return next((m for m in found if m[0] == "item"), found[0] if found else None)


def local_day(at: float) -> str:
    return datetime.fromtimestamp(at).date().isoformat()


def pr_refs(task: dict) -> set[str]:
    return {
        f"{m[1]}#{m[2]}".lower() for url in task.get("links") or [] if (m := PR_URL_RE.match(url))
    }


def number(task: dict) -> int:
    return int(task["id"][2:])


def route(settings: Settings, repos: set[str], item: Item | None = None) -> str:
    """ボット・チャット・題名は上から順に最初に合ったもの。リポジトリは行き先が 1 つのときだけ使う。"""
    if item:
        for rule in settings.routes:
            if (
                {item.bot_id, item.bot} & set(rule["bots"])
                or {item.chat_id, item.chat} & set(rule["chats"])
                or any(text in item.title for text in rule["titles"])
            ):
                return rule["initiative"]
    found = {rule["initiative"] for rule in settings.routes if repos & set(rule["repos"])}
    return found.pop() if len(found) == 1 else settings.unclassified


def item_status(item: Item, src: Source, task: dict | None) -> str:
    status = ITEM_STATUS[item.status]
    if item.status != "in_progress" or not item.prs:
        return status
    if not src.prs_ok:
        # PR を読めないときは、レビュー中かどうかの今の値を保つ。
        return "in_review" if task and task["status"] == "in_review" else status
    ready = (src.open_prs.get(ref) for ref in item.prs)
    return "in_review" if any(pr and not pr.draft for pr in ready) else status


def pr_status(pr: Pr) -> str:
    if pr.state == "OPEN":
        return "in_progress" if pr.draft else "in_review"
    return "done" if pr.state == "MERGED" else "canceled"


def make_plan(
    settings: Settings, src: Source, tasks: list[dict], now: float, read_prs=read_prs_by_id
) -> Plan:
    plan = Plan(errors=list(src.errors))
    synced: dict[tuple[str, str], dict] = {}
    known_prs = {key[1] for task in tasks for key in marks(task) if key[0] == "github-pr"}
    manual: dict[str, list[dict]] = {}  # PR の ref か題名 → 手書きのタスク
    for task in sorted(tasks, key=number):
        key = mark(task)
        if key is None:
            for ref in {*pr_refs(task), " ".join(task["title"].split())}:
                manual.setdefault(ref, []).append(task)
        elif key in synced:
            plan.errors.append(f"{task['id']} は {synced[key]['id']} と同じ同期元を持っています")
        else:
            synced[key] = task
    pr_tasks = {k[1]: t for k, t in synced.items() if k[0] == "github-pr"}
    current_refs = {pr.id: pr.ref for pr in src.open_prs.values()}

    def own_ref(node: str) -> str | None:
        """印の PR の今の ref。人が足したリンクは対応に使わない。"""
        if node in current_refs:
            return current_refs[node]
        line = PR_LINE_RE.search(pr_tasks[node]["notes"])
        return line[1].lower() if line else None

    def change(task: dict, want: dict, closed: float | None, notes: str | None = None) -> None:
        edits = {}
        if notes:
            edits["notes"] = f"{task['notes']}\n{notes}"
        if want["title"] != task["title"]:
            edits["title"] = want["title"]
        # 人が選んだ取り組みを戻さないように、未分類からだけ動かす。
        if (
            task["initiative"] == settings.unclassified
            and want["initiative"] != settings.unclassified
        ):
            edits["initiative"] = want["initiative"]
        if want["status"] != task["status"]:
            edits["status"] = want["status"]
            if closed and want["status"] in CLOSED:
                edits["completed"] = local_day(closed)
        have = {url.lower() for url in task.get("links") or []}
        if links := [url for url in want["links"] if url.lower() not in have]:
            edits["links"] = links
        current = task.get("blocked_reason")
        if (
            want["status"] not in CLOSED
            and (not current or current.startswith(REASON))
            and want["blocked_reason"] != (current or None)
        ):
            edits["blocked_reason"] = want["blocked_reason"]
        if edits:
            plan.changes.append({"task": task, "edits": edits})
        else:
            plan.unchanged += 1

    def add(key: str, detail: str, want: dict, closed: float | None) -> None:
        args = {k: v for k, v in want.items() if v}
        args["notes"] = f"同期元: {key}\n{detail}"
        if closed and want["status"] in CLOSED:
            args["completed"] = local_day(closed)
        plan.adds.append({"key": key, "args": args})

    def represented(refs, title: str, status: str) -> bool:
        """同じ PR か同じ題名の手書きのタスクが、もうこの作業を表しているか。"""
        same = [t for ref in [*refs, title] for t in manual.get(ref, [])]
        # 手書きのタスクが終わっていて元が動いているなら、別の作業として載せる。
        if status not in CLOSED:
            same = [t for t in same if t["status"] not in CLOSED]
        if same:
            first = min(same, key=number)
            plan.matched.append(
                {"id": first["id"], "status": first["status"], "title": title, "source": status}
            )
        return bool(same)

    linked: dict[str, Item] = {}
    for item in sorted(src.items, key=lambda x: x.number):
        for ref in item.prs:
            linked.setdefault(ref, item)
        task = synced.get(("item", item.uid))
        source_mark, detail = f"item:{item.uid}", f"Item #{item.number}（{item.bot}）"
        notes = None
        if task is None:
            # 先に PR だけで載せたタスクがあれば、新しく作らずに引き継ぐ。
            candidates = [
                (node, t)
                for node, t in pr_tasks.items()
                if own_ref(node) in item.prs
                and not MERGED_RE.search(t["notes"])
                # 終わったタスクの記録を、動いている別の作業で書き換えない。
                and (t["status"] not in CLOSED or ITEM_STATUS[item.status] in CLOSED)
            ]
            if candidates and not src.items_ok:
                # どの Item が引き継ぐかは、全部を読めたときだけ決める。
                plan.skip("引き継ぎを保留（Item の一部を読めない）")
                continue
            if candidates:
                # 引き継いだ Item を印に残し、以後は Item のタスクとして扱う。
                node, task = candidates[0]
                del pr_tasks[node]
                notes = f"同期元: {source_mark}\n{detail}"
        want = {
            "title": item.title,
            "initiative": route(settings, {ref.split("#")[0] for ref in item.prs}, item),
            "status": item_status(item, src, task),
            "blocked_reason": item.reason,
            "links": list(item.prs.values()),
        }
        if task:
            change(task, want, item.closed, notes)
            continue
        closed = want["status"] in CLOSED
        if closed and (item.closed is None or date.fromtimestamp(item.closed) < settings.since):
            plan.skip("since より前に終わった Item")
            continue
        if closed and item.closed < (settings.completed_since or 0):
            plan.skip("completed_since より前に終わった Item")
            continue
        if represented(item.prs, item.title, want["status"]):
            continue
        add(source_mark, detail, want, item.closed)

    if not src.items_ok or not src.prs_ok:
        # Item に紐づくかどうかか PR の状態が分からないので、PR だけのタスクには触らない。
        plan.skip("PR だけのタスクの同期を保留（読み取りの失敗）")
        return plan

    by_id = {pr.id: pr for pr in [*src.finished_prs.values(), *src.open_prs.values()]}
    lookup = [n for n, t in pr_tasks.items() if n not in by_id and t["status"] not in CLOSED]
    if lookup:
        try:
            by_id.update(read_prs(lookup))
        except ReadError as e:
            plan.errors.append(str(e))
    for node, task in pr_tasks.items():
        owner = linked.get(own_ref(node) or "")
        merged = MERGED_RE.search(task["notes"])
        if merged or owner:
            # その PR を持つ Item のタスクが別にあるので、二重に数えないように閉じる。
            if task["status"] in CLOSED:
                plan.unchanged += 1
                continue
            edits = {"status": "canceled"}
            if not merged:
                edits["notes"] = f"{task['notes']}\n統合先: item:{owner.uid}"
            plan.changes.append({"task": task, "edits": edits})
            continue
        pr = by_id.get(node)
        if task["status"] in CLOSED and (pr is None or pr.state != "OPEN"):
            plan.unchanged += 1
        elif pr:
            change(
                task,
                {
                    "title": pr.title,
                    "initiative": route(settings, {pr.ref.split("#")[0]}),
                    "status": pr_status(pr),
                    "blocked_reason": None,
                    "links": [pr.url],
                },
                pr.closed,
            )
        else:
            plan.errors.append(f"{task['id']} の PR を読めないため、変えません")

    since = datetime.combine(settings.since, datetime.min.time()).timestamp()
    # Item のタスクに残っているリンクも見て、Item が PR を外しても別のタスクにしない。
    covered = linked.keys() | {r for k, t in synced.items() if k[0] == "item" for r in pr_refs(t)}
    for pr in sorted(by_id.values(), key=lambda x: (x.created, x.ref)):
        repo = pr.ref.split("#")[0]
        if pr.id in known_prs or pr.ref in covered:
            continue
        if pr.bot:
            plan.skip("bot の PR")
        elif repo in settings.exclude_repos:
            plan.skip("対象外のリポジトリの PR")
        elif pr.created < since:
            plan.skip("since より前の PR")
        elif represented([pr.ref], pr.title, pr_status(pr)):
            continue
        elif now - pr.created < PR_GRACE_SECONDS:
            plan.skip("作られて 24 時間以内の PR")
        else:
            add(
                f"github-pr:{pr.id}",
                f"GitHub PR {pr.ref}",
                {
                    "title": pr.title,
                    "initiative": route(settings, {repo}),
                    "status": pr_status(pr),
                    "blocked_reason": None,
                    "links": [pr.url],
                },
                pr.closed,
            )
    return plan


# --- 書き込み ---


def create(client, op: str, key: str, args: dict) -> None:
    from .api import ApiError

    # 同じ同期元からは同じ操作 ID を作る。別の端末と同時に動いても 1 件しか入らない。
    for attempt in range(5):
        op_id = str(uuid5(NAMESPACE_URL, f"roadmap-sync:{key}:{attempt}"))
        try:
            client.write(op, args, op_id)
            return
        except ApiError as e:
            # 中止で確定した操作 ID は二度と使えないので、次の番号へ進む。
            if e.error != "op_aborted" or attempt == 4:
                raise


def change_task(client, task: dict, edits: dict) -> None:
    version = task["version"]

    def write(op: str, **args) -> None:
        nonlocal version
        version = client.write(op, {"id": task["id"], "version": version, **args})["version"]

    if fields := {k: edits[k] for k in ("title", "initiative", "notes") if k in edits}:
        write("edit_task", **fields)
    if "links" in edits:
        write("link", urls=edits["links"])
    if "status" in edits:
        write("set_status", **{k: edits[k] for k in ("status", "completed") if k in edits})
    if "blocked_reason" in edits:
        if edits["blocked_reason"]:
            write("block", reason=edits["blocked_reason"])
        else:
            write("unblock")


def apply_plan(client, settings: Settings, plan: Plan, known: set[str]) -> int:
    """書けた件数を返す。確かに断られたものは記録して続け、成否が分からなければ止まる。"""
    from .api import ApiError

    if settings.unclassified not in known and any(
        a["args"]["initiative"] == settings.unclassified for a in plan.adds
    ):
        initiative = {
            "id": settings.unclassified,
            "title": "未分類",
            "summary": "取り組みを決められなかったタスク",
        }
        try:
            create(client, "add_initiative", f"initiative:{settings.unclassified}", initiative)
        except SystemExit as e:
            plan.errors.append(f"取り組み {settings.unclassified} を作れません: {e}")
            return 0
    jobs = [(c["task"]["id"], change_task, (c["task"], c["edits"])) for c in plan.changes]
    jobs += [(a["key"], create, ("add_task", a["key"], a["args"])) for a in plan.adds]
    done = 0
    for name, func, args in jobs:
        try:
            func(client, *args)
            done += 1
        except ApiError as e:
            plan.errors.append(f"{name}: {e}")
            if e.status not in (400, 404, 409):
                plan.errors.append("残りの書き込みをやめました")
                break
        except SystemExit as e:
            plan.errors.append(f"{name}: {e}\n残りの書き込みをやめました。次の実行で読み直します")
            break
    return done


# --- コマンド ---


def add_parser(sub, common) -> None:
    sp = sub.add_parser(
        "sync",
        help="作業の Item と GitHub の PR を写す（既定は変更の一覧だけ）",
        parents=[common],
    )
    sp.add_argument("--apply", action="store_true", help="一覧のとおりに roadmap へ書き込む")
    sp.add_argument("--config", help=f"同期の設定（既定: {DEFAULT_CONFIG}）")


@contextmanager
def single_run():
    """この Mac で書き込む同期を 1 つに限る。別の checkout からの起動も同じロックで止める。"""
    path = Path(os.path.expanduser(LOCK))
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as e:
            raise SystemExit("ほかの同期が書き込み中です。終わってから実行してください") from e
        yield


def run(root: Path, args) -> tuple[dict, str, bool]:
    settings = load_settings(Path(os.path.expanduser(args.config or DEFAULT_CONFIG)))
    if args.apply:
        with single_run():
            return execute(root, settings, apply=True)
    return execute(root, settings, apply=False)


def execute(root: Path, settings: Settings, *, apply: bool) -> tuple[dict, str, bool]:
    from .api import Client

    def connect(config: dict) -> Client:
        if config["source"] != "api":
            raise SystemExit('同期は source = "api" で使ってください')
        return Client(config)

    def planned(client) -> Plan:
        tasks = client.request("/api/tasks?all=true")
        return make_plan(settings, src, tasks, datetime.now().timestamp())

    client = connect(configuration(root))
    known = {x["id"] for x in client.request("/api/initiatives")}
    if missing := {r["initiative"] for r in settings.routes} - known:
        raise SystemExit(f"同期の設定の取り組みがありません: {', '.join(sorted(missing))}")
    src = read_source(settings)
    if not apply:
        return report(planned(client), settings, False, 0)
    # 時間のかかる外の読み取りが終わってから、同じ checkout の CLI と移行を待たせる。
    # 待つ間に接続先とタスクが変わりうるので、ロックの中で読み直す。
    with write_lock(root) as config:
        client = connect(config)
        plan = planned(client)
        return report(plan, settings, True, apply_plan(client, settings, plan, known))


def report(plan: Plan, settings: Settings, apply: bool, written: int) -> tuple[dict, str, bool]:
    unclassified = sum(a["args"]["initiative"] == settings.unclassified for a in plan.adds)
    data = {
        "applied": apply,
        "ok": not plan.errors,
        "counts": {
            "add": len(plan.adds),
            "change": len(plan.changes),
            "unclassified": unclassified,
            "unchanged": plan.unchanged,
            "manual": len(plan.matched),
            "written": written,
        },
        "skipped": plan.skipped,
        "manual": plan.matched,
        "add": plan.adds,
        "change": [
            {"id": c["task"]["id"], "title": c["task"]["title"], "edits": c["edits"]}
            for c in plan.changes
        ],
        "errors": plan.errors,
    }
    lines = []
    for a in plan.adds:
        t = a["args"]
        lines.append(f"+ {t['initiative']:<20} {t['status']:<11} {t['title']}")
        if t.get("blocked_reason"):
            lines.append(f"    [止: {t['blocked_reason']}]")
    for c in plan.changes:
        lines.append(f"~ {c['task']['id']:<6} {c['task']['title']}")
        for key, value in c["edits"].items():
            old = "" if key == "links" else f"{c['task'].get(key) or '（なし）'} → "
            shown = " ".join(value) if key == "links" else value or "（なし）"
            lines.append(f"    {key}: {old}{shown}")
    for m in plan.matched:
        lines.append(f"= {m['id']:<6} 手書き {m['status']} / 同期元 {m['source']}: {m['title']}")
    lines += [f"- 写さない: {why} {n} 件" for why, n in plan.skipped.items()]
    lines += [f"! {e}" for e in plan.errors]
    lines.append(
        f"追加 {len(plan.adds)} 件（うち未分類 {unclassified} 件）、変更 {len(plan.changes)} 件、"
        f"変更なし {plan.unchanged} 件、手書きのタスクがあり写さない {len(plan.matched)} 件"
    )
    lines.append(
        f"書き込み済み {written} 件" if apply else "dry-run です。書き込むには --apply を付けます"
    )
    return data, "\n".join(lines), not plan.errors

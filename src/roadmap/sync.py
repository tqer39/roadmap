"""作業の Item と GitHub の PR、任意で Linear の Issue を roadmap へ写す（一方向）。

Item を管理するツールの CLI・GitHub・Linear は読むだけ。対応の印はタスクの notes に書く。notes を変えるのは同期だけなので、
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
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

from .store import CLOSED, DATE_MAX, DATE_MIN, SLUG_RE, configuration, graph_errors, write_lock

DEFAULT_CONFIG = "~/.config/roadmap/sync.toml"
LOCK = "~/.local/state/roadmap/sync.lock"
MARK_RE = re.compile(r"^同期元: (item|github-pr):(\S+)$", re.MULTILINE)
# PR だけのタスクを、同じ PR を持つ Item のタスクへ統合した印。以後は動かさない。
MERGED_RE = re.compile(r"^統合先: item:\S+$", re.MULTILINE)
PR_LINE_RE = re.compile(r"^GitHub PR (\S+#\d+)$", re.MULTILINE)
PR_URL_RE = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)(?:[/?#]|$)")
PR_REF_RE = re.compile(r"[\w.-]+/[\w.-]+#\d+")
# Linear の印は MARK_RE に入れない。Item と PR の同期からは、手書きのタスクと同じに見える。
# 番号は印のすぐ次の行だけを読む。人のメモにも「Linear …」で始まる行がありうる。
# shared/linear.ts の MARK と揃える（改行は LF と CRLF の両方）。
LINEAR_RE = re.compile(
    r"^同期元: linear:(\S+)\r?(?:\nLinear ([A-Za-z0-9]+-[0-9]+)\r?)?$", re.MULTILINE
)
LINEAR_URL_RE = re.compile(r"https://linear\.app/[^/]+/issue/[^/?#]+")
# Item か PR だけのタスクを、同じ作業の Issue のタスクへ合流させた印。合流が解けたら消す。
JOINED_RE = re.compile(r"\n?^合流先: Linear \S+$", re.MULTILINE)
# 終わった Issue も、閉じる直前に付いた PR を見落とさないように、この間は詳しく読む。
LINEAR_RECENT_SECONDS = 2 * 24 * 60 * 60
LINEAR_READERS = 6
# 詳しく読めない Issue があるときに、同じ作業かもしれない Item と PR の追加を待つ長さ。
LINEAR_HOLD_SECONDS = 24 * 60 * 60
# Linear が応答しないときに、残り全部の時間切れを待たないための打ち切り。続けて失敗した数で数え、
# 読めない Issue が少しあるだけでは止めない。
LINEAR_MAX_FAILURES = 6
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
# 状態の名前は利用者が変えられるので、種類で対応させる。started の中のレビュー中だけは設定の名前で決める。
LINEAR_STATUS = {
    "triage": "backlog",
    "backlog": "backlog",
    "unstarted": "todo",
    "started": "in_progress",
    "completed": "done",
    "canceled": "canceled",
    "duplicate": "canceled",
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
class LinearSettings:
    enabled: bool
    command: list[str]
    team: str
    review_states: set[str]
    projects: dict[str, str]  # Linear のプロジェクト名 → 取り組み
    notice_at: int = 200  # 保管していない Issue がこの数を超えたら知らせる。0 なら知らせない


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
    linear: LinearSettings | None = None


ROUTE_KEYS = ("repos", "bots", "chats", "titles")


def load_linear(raw: object) -> LinearSettings:
    if not isinstance(raw, dict):
        raise SystemExit("同期の設定: [linear] の形が違います")
    if extra := raw.keys() - {
        "enabled",
        "command",
        "team",
        "review_states",
        "projects",
        "notice_at",
    }:
        raise SystemExit(
            f"同期の設定: [linear] に知らない項目があります: {', '.join(sorted(extra))}"
        )
    enabled = raw.get("enabled", False)
    if not isinstance(enabled, bool):
        raise SystemExit("同期の設定: linear.enabled は true か false にしてください")
    command = raw.get("command")
    review = raw.get("review_states", ["In Review"])
    for key, value in (("command", command), ("review_states", review)):
        if not isinstance(value, list) or not all(isinstance(x, str) and x for x in value):
            raise SystemExit(f"同期の設定: linear.{key} は空でない文字列の配列にしてください")
    if not command:
        raise SystemExit("同期の設定: linear.command に Linear を読むコマンドを指定してください")
    team = raw.get("team")
    if not isinstance(team, str) or not team:
        raise SystemExit("同期の設定: linear.team にチームのキーを指定してください")
    projects = raw.get("projects", {})
    if not isinstance(projects, dict) or not all(
        isinstance(slug, str) and SLUG_RE.match(slug) for slug in projects.values()
    ):
        raise SystemExit("同期の設定: [linear.projects] の値は取り組みの ID にしてください")
    notice_at = raw.get("notice_at", 200)
    if type(notice_at) is not int or notice_at < 0:
        raise SystemExit("同期の設定: linear.notice_at は 0 以上の整数にしてください")
    return LinearSettings(enabled, command, team, set(review), projects, notice_at)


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
        "linear",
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
        linear=load_linear(raw["linear"]) if "linear" in raw else None,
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
    issue_urls: set[str] = field(default_factory=set)  # 付いている Linear の Issue


@dataclass
class Issue:
    id: str
    key: str  # ABC-12
    url: str
    title: str
    status: str
    due: str | None
    project: str | None
    updated: float
    # 1 件ずつ読む分。読んでいなければ detailed が False で、依存と親子を変えない。
    detailed: bool = False
    blocked_by: set[str] = field(default_factory=set)
    children: set[str] = field(default_factory=set)
    prs: list[str] = field(default_factory=list)


@dataclass
class Source:
    items: list[Item] = field(default_factory=list)
    open_prs: dict[str, Pr] = field(default_factory=dict)
    finished_prs: dict[str, Pr] = field(default_factory=dict)
    items_ok: bool = True
    prs_ok: bool = True
    errors: list[str] = field(default_factory=list)
    issues: list[Issue] = field(default_factory=list)
    issues_ok: bool = True  # Issue の一覧を全部読めたか
    unarchived: set[str] | None = None  # 保管していない Issue の ID。読めなければ None


def run_json(command: list[str], timeout: int = 120) -> dict:
    """読み取りの命令を実行する。本文には個人の情報があるので、失敗の文に出力を載せない。"""
    name = " ".join(command[:4])
    try:
        result = subprocess.run(
            command, capture_output=True, text=True, check=False, timeout=timeout
        )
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
    issue_urls = set()
    for link in raw["links"]:
        if link["kind"] == "url" and (issue := LINEAR_URL_RE.match(link.get("ref") or "")):
            issue_urls.add(issue[0].lower())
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
        issue_urls=issue_urls,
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


def parse_issue(raw: dict, review_states: set[str]) -> Issue:
    state = raw["state"]
    if state["type"] not in LINEAR_STATUS:
        raise ValueError(f"知らない状態の種類です: {state['type']}")
    status = LINEAR_STATUS[state["type"]]
    if status == "in_progress" and state["name"] in review_states:
        status = "in_review"
    title = " ".join(raw["title"].split())
    # URL の末尾は題名から作られるので落とす。残すと、題名を変えるたびにリンクが増える。
    url = LINEAR_URL_RE.match(raw["url"])
    if not re.fullmatch(r"\S+", raw["id"]) or not raw["identifier"] or not title or not url:
        raise ValueError("ID・番号・題名・URL のどれかが違います")
    due = raw["dueDate"]
    return Issue(
        id=raw["id"],
        key=raw["identifier"],
        url=url[0],
        title=title,
        status=status,
        due=date.fromisoformat(due).isoformat() if due is not None else None,
        project=raw["project"]["name"] if raw["project"] else None,
        updated=datetime.fromisoformat(raw["updatedAt"]).timestamp(),
    )


def linear_result(settings: LinearSettings, *args: str, timeout: int = 120) -> dict:
    data = run_json([*settings.command, *args, "--json"], timeout)
    if data.get("ok") is not True or not isinstance(data.get("result"), dict):
        raise ReadError(f"Linear のコマンド（{args[0]}）が失敗しました")
    return data["result"]


def linear_list(settings: LinearSettings, *args: str) -> tuple[list, bool]:
    """Issue の一覧と、途中で切れていないか。件数を指定しなければ全件が返る。"""
    result = linear_result(settings, "list-issues", *args)
    rows, meta = result.get("issues"), result.get("meta")
    if not isinstance(rows, list) or not isinstance(meta, dict):
        raise ReadError("Linear の Issue の一覧の形が違います")
    whole = (
        result.get("truncated") is False
        and meta.get("hasMore") is False
        and meta.get("partial") is False
        and not meta.get("workspaceErrors")
        and meta.get("returned") == len(rows)
    )
    return rows, whole


def check_team(settings: LinearSettings) -> None:
    """キーを間違えても一覧は空で成功するので、チームがあることを確かめる。"""
    teams = linear_result(settings, "team", "list").get("teams")
    if not isinstance(teams, list):
        raise ReadError("Linear のチームの一覧の形が違います")
    names = {t.get(key) for t in teams if isinstance(t, dict) for key in ("id", "key", "name")}
    if settings.team not in names:
        raise ReadError("Linear に linear.team のチームがありません。キーを確かめてください")


def read_linear(settings: LinearSettings) -> tuple[list[Issue], list[str]]:
    """保管分も含む Issue と、読めなかったものの説明。説明があれば、全部は読めていない。"""
    rows, whole = linear_list(settings, "--team", settings.team, "--include-archived")
    if not rows:
        check_team(settings)
    errors = []
    if not whole:
        errors.append(f"Linear の Issue を一部（{len(rows)} 件）しか読めませんでした")
    issues: dict[str, Issue] = {}
    for n, row in enumerate(rows, 1):
        try:
            issue = parse_issue(row, settings.review_states)
            issues[issue.id] = issue
        except (AttributeError, KeyError, TypeError, ValueError) as e:
            key = row.get("identifier") if isinstance(row, dict) else None
            errors.append(f"Linear の {key or f'{n} 件目'} を読めません（{type(e).__name__}: {e}）")
    return list(issues.values()), errors


def read_unarchived(settings: LinearSettings) -> set[str]:
    # 無料枠はワークスペース全体で数えるので、チームで絞らない。
    rows, whole = linear_list(settings)
    if not whole:
        raise ReadError("保管していない Linear の Issue を一部しか読めませんでした")
    try:
        return {row["id"] for row in rows}
    except (KeyError, TypeError) as e:
        raise ReadError("Linear の Issue の一覧の形が違います") from e


def read_detail(settings: LinearSettings, issue: Issue) -> None:
    """一覧に無い依存・子・PR を読む。欠けがあれば、消えたものと区別できないので失敗にする。"""
    sections = ("relations", "children", "attachments")
    result = linear_result(
        settings, "issue", issue.key, *(f"--{x}" for x in sections), "--depth", "1", timeout=30
    )
    try:
        meta = result["meta"]
        if result["issue"]["id"] != issue.id:
            raise ReadError("別の Issue が返りました")
        if meta["partial"] or meta["includeErrors"]:
            raise ReadError("一部しか読めませんでした")
        for name in sections:
            part = meta["sections"][name]
            if part["capReached"] or part["returned"] != len(result[name]):
                raise ReadError("一部しか読めませんでした")
        blocked_by = {
            x["relatedIssue"]["id"]
            for x in result["relations"]
            if (x["type"], x["direction"]) == ("blocks", "inbound")
        }
        children = {x["id"] for x in result["children"]}
        prs = [
            m[0].rstrip("/?#") for x in result["attachments"] if (m := PR_URL_RE.match(x["url"]))
        ]
    except (AttributeError, KeyError, TypeError) as e:
        raise ReadError(f"応答の形が違います（{type(e).__name__}）") from e
    issue.blocked_by, issue.children, issue.prs = blocked_by, children, prs
    issue.detailed = True


def read_details(settings: LinearSettings, issues: list[Issue], now: float) -> list[str]:
    """動いているものと、最近変わったものだけを読む。"""
    targets = [
        x for x in issues if x.status not in CLOSED or x.updated >= now - LINEAR_RECENT_SECONDS
    ]
    errors: list[str] = []
    unread: list[str] = []
    streak = 0

    def read(issue: Issue) -> None:
        nonlocal streak
        if streak >= LINEAR_MAX_FAILURES:
            unread.append(issue.key)
            return
        try:
            read_detail(settings, issue)
            streak = 0
        except ReadError as e:
            streak += 1
            errors.append(f"Linear の {issue.key} の依存と親子を読めません（{e}）")

    with ThreadPoolExecutor(LINEAR_READERS) as pool:
        list(pool.map(read, targets))
    if unread:
        errors.append(f"失敗が続いたので、残り {len(unread)} 件の依存と親子を読みませんでした")
    return errors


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
    if settings.linear and settings.linear.enabled:
        src.issues_ok = False
        try:
            src.issues, errors = read_linear(settings.linear)
            src.issues_ok = not errors
            src.errors += errors
            src.errors += read_details(settings.linear, src.issues, datetime.now().timestamp())
            src.unarchived = read_unarchived(settings.linear)
        except ReadError as e:
            src.errors.append(str(e))
    return src


# --- 計画（読んだものから、足すものと変えるものを決める。外へは何もしない） ---


@dataclass
class LinearReport:
    """Linear を使うときだけ出す、書き込み以外の知らせ。題名は入れない。"""

    unarchived: int | None = None
    over_limit: bool = False
    joined: int = 0  # Issue のタスクに合流し、別のタスクにしない Item
    stale: list[dict] = field(default_factory=list)  # Item は終わったのに Issue が開いている
    open_items: list[dict] = field(default_factory=list)  # Issue は終わったのに Item が動いている
    handwritten: int = 0  # Linear にも Item・PR にも無い、動いている手書きのタスク
    notices: list[str] = field(default_factory=list)


@dataclass
class Owner:
    """Item と PR の合流先になる、Linear の Issue のタスク。"""

    issue: Issue | None  # 今回読めなければ None
    task: dict | None  # この回に足すものは None
    key: str
    url: str
    closed: bool
    refs: set[str]  # PR
    items: list[Item] = field(default_factory=list)


@dataclass
class Plan:
    adds: list[dict] = field(default_factory=list)
    changes: list[dict] = field(default_factory=list)
    skipped: dict[str, int] = field(default_factory=dict)
    matched: list[dict] = field(default_factory=list)  # 手書きのタスクがあるので写さないもの
    errors: list[str] = field(default_factory=list)
    unchanged: int = 0
    linear: LinearReport | None = None

    def skip(self, why: str) -> None:
        self.skipped[why] = self.skipped.get(why, 0) + 1


def marks(task: dict) -> list[tuple[str, str]]:
    return MARK_RE.findall(task.get("notes") or "")


def mark(task: dict) -> tuple[str, str] | None:
    """タスクの同期元。Item が引き継いだタスクには両方の印があり、Item を優先する。"""
    found = marks(task)
    return next((m for m in found if m[0] == "item"), found[0] if found else None)


def linear_mark(task: dict) -> str | None:
    found = LINEAR_RE.search(task.get("notes") or "")
    return found[1] if found else None


def linear_notes(issue: Issue) -> str:
    return f"同期元: linear:{issue.id}\nLinear {issue.key}"


def linear_key(task: dict) -> str:
    found = LINEAR_RE.search(task.get("notes") or "")
    return (found and found[2]) or task["id"]


def edge_plan(src: Source, tasks: list[dict], task_of: dict[str, str]) -> tuple[dict, list[str]]:
    """タスク → 変える依存と親。Linear で消えたと確かめられた Issue 同士のものだけを消す。"""
    notices: list[str] = []
    now = {t["id"]: {**t, "depends_on": list(t.get("depends_on") or [])} for t in tasks}
    before = {tid: (t["depends_on"], t.get("parent")) for tid, t in now.items()}
    issues = {x.id: x for x in src.issues if x.id in task_of}
    # 保管した Issue は相手側の一覧から消えうるので、無いことを「外した」と扱わない。
    sure = {task_of[x] for x in issues if src.unarchived and x in src.unarchived}
    linear = set(task_of.values())
    parent_of = {
        task_of[c]: task_of[x.id]
        for x in issues.values()
        if x.detailed
        for c in x.children
        if c in issues
    }
    adds: list[tuple[str, str, str]] = []
    for issue in issues.values():
        task = now[task_of[issue.id]]
        if issue.detailed:
            want = {task_of[b] for b in issue.blocked_by if b in task_of}
            adds += [(task["id"], "depends_on", d) for d in sorted(want - set(task["depends_on"]))]
            if task["id"] in sure:
                task["depends_on"] = [d for d in task["depends_on"] if d in want or d not in sure]
        parent, wanted = task.get("parent"), parent_of.get(task["id"])
        if parent == wanted:
            continue
        if wanted and parent and parent not in linear:
            notices.append(
                f"{task['id']} は Linear 以外のタスク {parent} の子なので、Linear の親を写しません"
            )
            continue
        read_parent = any(x.detailed and task_of[x.id] == parent for x in issues.values())
        if wanted or (read_parent and parent in sure and task["id"] in sure):
            task["parent"] = None
        if wanted:
            adds.append((task["id"], "parent", wanted))

    idx = {tid: (t, None) for tid, t in now.items()}
    refused = []
    for tid, key, value in adds:
        task = now[tid]
        old = task.get(key)
        task[key] = [*old, value] if key == "depends_on" else value
        if graph_errors(idx):
            # サーバーも必ず断る。毎回失敗しないように、書かずに知らせる。
            task[key] = old
            if key == "parent":
                refused.append(tid)
            name = "依存" if key == "depends_on" else "親"
            notices.append(f"{tid} の{name} {value} は、循環か親子の間の依存になるので写しません")
    for tid in refused:
        # 写せなかった親の代わりに今の親を残す。新しい形と合わなければ、親なしにする。
        now[tid]["parent"] = before[tid][1]
        if graph_errors(idx):
            now[tid]["parent"] = None
    edits: dict[str, dict] = {}
    for tid, (deps, parent) in before.items():
        if now[tid]["depends_on"] != deps:
            edits.setdefault(tid, {})["depends_on"] = now[tid]["depends_on"]
        if now[tid].get("parent") != parent:
            edits.setdefault(tid, {})["parent"] = now[tid]["parent"]
    return edits, notices


def linear_due(issue: Issue, task: dict | None, notices: list[str]) -> str | None:
    """サーバーが必ず断る期限は写さず、今の値を保つ。"""
    due, start = issue.due, (task or {}).get("start")
    if due and not DATE_MIN <= due <= DATE_MAX:
        why = f"{DATE_MIN}〜{DATE_MAX} の外"
    elif due and start and due < start:
        why = f" roadmap の開始日 {start} より前"
    else:
        return due
    notices.append(f"{task['id'] if task else issue.key} の期限 {due} は{why}なので写しません")
    return (task or {}).get("due")


def title_key(title: str) -> str:
    return " ".join(title.split())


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
        elif owners and JOINED_RE.search(task["notes"] or ""):
            edits["notes"] = JOINED_RE.sub("", task["notes"])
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
        if "due" in want and want["due"] != task.get("due"):
            edits["due"] = want["due"]
        edits |= want.get("edges", {})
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

    owners: list[Owner] = []
    # 新しい Issue を読めていない間は、同じ作業かを確かめられない Item と PR を足さない。
    # 直ったあとに合流しても、中止のタスクが残るため。読めない Issue が続いても、1 日で足す。
    unsure = False
    if settings.linear and settings.linear.enabled:
        info = plan.linear = LinearReport()
        unsure = not src.issues_ok or any(
            not x.detailed and x.updated >= now - LINEAR_HOLD_SECONDS for x in src.issues
        )
        if src.unarchived is not None:
            info.unarchived = len(src.unarchived)
            info.over_limit = 0 < settings.linear.notice_at < info.unarchived
            if info.over_limit:
                info.notices.append(
                    f"保管していない Linear の Issue が {info.unarchived} 件あります"
                    f"（知らせる目安 {settings.linear.notice_at} 件、無料枠 250 件）"
                )
        issue_tasks: dict[str, dict] = {}
        waiting: dict[str, list[dict]] = {}  # 題名 → まだ印のない手書きのタスク
        for task in sorted(tasks, key=number):
            if issue_id := linear_mark(task):
                if issue_id in issue_tasks:
                    first = issue_tasks[issue_id]["id"]
                    plan.errors.append(f"{task['id']} は {first} と同じ同期元を持っています")
                else:
                    issue_tasks[issue_id] = task
            elif mark(task) is None:
                waiting.setdefault(title_key(task["title"]), []).append(task)
        # 対応の印を付ける前のタスク（同じ題名の Issue がある）は、「Linear に無い」に数えない。
        unlinked = {issue.title for issue in src.issues if issue.id not in issue_tasks}
        info.handwritten = sum(
            t["status"] not in CLOSED
            for title, same in waiting.items()
            if title not in unlinked
            for t in same
        )
        by_id = {issue.id: issue for issue in src.issues}
        for issue_id, task in issue_tasks.items():
            issue = by_id.get(issue_id)
            if issue is None:
                # 削除か読み取りの失敗かを区別できないので、完了や中止にはしない。
                plan.skip("Linear の一覧に無いため今のまま残すタスク")
            urls = (LINEAR_URL_RE.match(url) for url in task.get("links") or [])
            url = issue.url if issue else next((m[0] for m in urls if m), "")
            status = issue.status if issue else task["status"]
            key = issue.key if issue else linear_key(task)
            owners.append(Owner(issue, task, key, url.lower(), status in CLOSED, pr_refs(task)))
        for issue in src.issues:
            closed = issue.status in CLOSED
            if issue.id in issue_tasks:
                continue
            # 終わった手書きのタスクと同じ題名の動いている Issue は、別の作業として足す。
            if any(closed or t["status"] not in CLOSED for t in waiting.get(issue.title, [])):
                plan.skip(
                    "同じ題名の手書きのタスクがある Linear の Issue（--link-linear で対応付ける）"
                )
            elif closed and date.fromtimestamp(issue.updated) < settings.since:
                plan.skip("since より前に終わった Linear の Issue")
            elif closed and issue.updated < (settings.completed_since or 0):
                plan.skip("completed_since より前に終わった Linear の Issue")
            else:
                owners.append(Owner(issue, None, issue.key, issue.url.lower(), closed, set()))
        links: dict[str, list[str]] = {}
        for owner in owners:
            urls = [*owner.issue.prs] if owner.issue else []
            for item in src.items:
                if owner.url in item.issue_urls:
                    urls += item.prs.values()
            unique = {url.lower(): url for url in reversed(urls)}
            links[owner.key] = list(reversed(unique.values()))
            owner.refs |= pr_refs({"links": urls})
        task_of = {issue_id: task["id"] for issue_id, task in issue_tasks.items()}
        edges, notices = edge_plan(src, tasks, task_of)
        info.notices += notices
        for owner in owners:
            issue, task = owner.issue, owner.task
            if issue is None:
                continue
            want = {
                "title": issue.title,
                "initiative": settings.linear.projects.get(
                    issue.project or "", settings.unclassified
                ),
                "status": issue.status,
                # 待ちの理由は Linear に無いので、roadmap の値を保つ。
                "blocked_reason": task.get("blocked_reason") if task else None,
                "links": [issue.url, *links[owner.key]],
                "due": linear_due(issue, task, info.notices),
            }
            if task:
                change(task, want | {"edges": edges.get(task["id"], {})}, issue.updated)
            else:
                # 依存と親は、相手のタスクが揃う次の回に付ける。
                add(f"linear:{issue.id}", f"Linear {issue.key}", want, issue.updated)

    def owner_of(refs: set[str], urls: set[str] = frozenset()) -> Owner | None:
        """Item か PR と同じ作業の Issue。終わった Issue には、そこに無い PR を持つ作業を入れない。"""
        named = (o for o in owners if o.url in urls)
        shared = (o for o in owners if refs & o.refs and (not o.closed or refs <= o.refs))
        return next(named, None) or next(shared, None)

    def join(task: dict, owner: Owner) -> None:
        """Issue のタスクと二重に数えないように中止にする。合流が解けたら同期元の状態に戻る。"""
        waiting = [
            t["id"]
            for t in tasks
            if task["id"] in (t.get("depends_on") or []) and t["status"] not in CLOSED
        ]
        if waiting:
            plan.linear.notices.append(
                f"{' '.join(waiting)} は、合流で中止になる {task['id']} を待っています。"
                f"依存を Linear {owner.key} のタスクに付け替えてください"
            )
        line = f"合流先: Linear {owner.key}"
        notes = f"{JOINED_RE.sub('', task['notes'])}\n{line}"
        edits = {"notes": notes} if notes != task["notes"] else {}
        if task["status"] != "canceled":
            edits["status"] = "canceled"
        if edits:
            plan.changes.append({"task": task, "edits": edits})
        else:
            plan.unchanged += 1

    linked: dict[str, Item] = {}
    for item in sorted(src.items, key=lambda x: x.number):
        for ref in item.prs:
            linked.setdefault(ref, item)
        task = synced.get(("item", item.uid))
        source_mark, detail = f"item:{item.uid}", f"Item #{item.number}（{item.bot}）"
        notes = None
        if owner := owner_of(set(item.prs), item.issue_urls):
            owner.items.append(item)
            if task:
                join(task, owner)
            continue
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
        if unsure and (item.prs or item.issue_urls):
            plan.skip("Linear の一部を読めないため追加を待つ Item")
            continue
        add(source_mark, detail, want, item.closed)

    for owner in owners:
        if not owner.items:
            continue
        plan.linear.joined += len(owner.items)
        row = {"issue": owner.key, "id": owner.task["id"] if owner.task else None}
        live = [x for x in owner.items if ITEM_STATUS[x.status] not in CLOSED]
        moving = [x.number for x in live]
        if owner.issue is None and src.issues_ok and live:
            # 一覧から消えた Issue はもう変わらないので、動いている Item に合わせる。
            task, item = owner.task, live[0]
            want = {
                "title": task["title"],
                "initiative": task["initiative"],
                "status": item_status(item, src, task),
                "blocked_reason": item.reason,
                "links": list(item.prs.values()),
            }
            change(task, want, None)
            plan.linear.notices.append(
                f"{task['id']} の Issue（{owner.key}）は Linear の一覧に無いので、"
                f"動いている Item #{item.number} の状態に合わせます"
            )
            continue
        if owner.closed and moving:
            plan.linear.open_items.append(row | {"items": moving})
        elif not owner.closed and not moving and any(x.status == "done" for x in owner.items):
            plan.linear.stale.append(row | {"items": [x.number for x in owner.items]})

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
        ref = own_ref(node)
        if ref and (issue_owner := owner_of({ref})):
            join(task, issue_owner)
            continue
        owner = linked.get(ref or "")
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
        if pr.id in known_prs or pr.ref in covered or owner_of({pr.ref}):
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
        elif unsure:
            plan.skip("Linear の一部を読めないため追加を待つ PR")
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


# --- Linear との対応付け ---


@dataclass
class LinkPlan:
    plan: Plan = field(default_factory=Plan)
    links: list[dict] = field(default_factory=list)
    undecided: list[dict] = field(default_factory=list)
    already: int = 0
    unmatched: int = 0


def parse_picks(values: list[str]) -> dict[str, str]:
    picks = {}
    for value in values:
        task_id, sep, key = value.partition("=")
        if not sep or not task_id or not key:
            raise SystemExit("--pick は T-12=ABC-3 の形にしてください")
        if task_id in picks or key in picks.values():
            raise SystemExit("--pick に同じタスクか Issue が 2 回あります")
        picks[task_id] = key
    return picks


def make_link_plan(issues: list[Issue], tasks: list[dict], picks: dict[str, str]) -> LinkPlan:
    """印のない手書きのタスクを、題名が 1 対 1 で合う Issue に結ぶ。迷うものは選ばずに示す。"""
    out = LinkPlan()
    by_key = {issue.key: issue for issue in issues}
    by_id = {task["id"]: task for task in tasks}
    taken = {m for task in tasks if (m := linear_mark(task))}
    # 印の付いたものも候補に数える。残りが 1 つになっただけで、自動で結ばないため。
    hand: dict[str, list[dict]] = {}
    for task in sorted(tasks, key=number):
        if mark(task) is None:
            hand.setdefault(title_key(task["title"]), []).append(task)
    titles: dict[str, int] = {}
    for issue in issues:
        titles[issue.title] = titles.get(issue.title, 0) + 1

    def link(task: dict, issue: Issue) -> None:
        notes = "\n".join(x for x in (task.get("notes"), linear_notes(issue)) if x)
        out.plan.changes.append({"task": task, "edits": {"notes": notes}})
        differs = {
            key: [task.get(key), value]
            for key, value in (("status", issue.status), ("due", issue.due))
            if task.get(key) != value
        }
        out.links.append(
            {
                "id": task["id"],
                "issue": issue.key,
                "title": issue.title,
                "differs": differs,
                "due_before_start": bool(
                    issue.due and task.get("start") and issue.due < task["start"]
                ),
            }
        )

    chosen = set()
    for task_id, key in picks.items():
        task, issue = by_id.get(task_id), by_key.get(key)
        if task is None or issue is None:
            raise SystemExit(f"--pick {task_id}={key}: タスクか Issue がありません")
        if linear_mark(task) == issue.id:
            continue  # 途中で止まった実行のやり直し。下で「印あり」に数える。
        if mark(task) or linear_mark(task) or issue.id in taken:
            raise SystemExit(f"--pick {task_id}={key}: もう同期元が決まっています")
        link(task, issue)
        chosen |= {task_id, issue.id}
    for issue in issues:
        if issue.id in taken:
            out.already += 1
        if issue.id in taken or issue.id in chosen:
            continue
        same = hand.get(issue.title, [])
        free = [t for t in same if not linear_mark(t) and t["id"] not in chosen]
        if not free:
            out.unmatched += 1
        elif (
            len(same) == 1
            and titles[issue.title] == 1
            # 終わった記録を、同じ題名の新しい作業で開き直さない。
            and (issue.status in CLOSED or free[0]["status"] not in CLOSED)
        ):
            link(free[0], issue)
        else:
            out.undecided.append(
                {"issue": issue.key, "title": issue.title, "tasks": [t["id"] for t in free]}
            )
    return out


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


def writer(client, task: dict):
    def write(op: str, **args) -> None:
        # 変更の一覧は書き込む前の値で示すので、版だけを進める。
        task["version"] = client.write(op, {"id": task["id"], "version": task["version"], **args})[
            "version"
        ]

    return write


def loosen_task(client, task: dict, edits: dict) -> None:
    """外す依存と、変える前の親を外す。"""
    write = writer(client, task)
    if "depends_on" in edits:
        if gone := [d for d in task.get("depends_on") or [] if d not in edits["depends_on"]]:
            write("depend", deps=gone, remove=True)
    if "parent" in edits and task.get("parent"):
        write("set_parent", parent=None)


def change_task(client, task: dict, edits: dict) -> None:
    write = writer(client, task)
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
    if "due" in edits:
        write("schedule", **({"due": edits["due"]} if edits["due"] else {"clear": ["due"]}))
    # ほかのタスクの形にもよるので、断られてもほかの欄が書けているように最後に書く。
    old = task.get("depends_on") or []
    if added := [d for d in edits.get("depends_on", []) if d not in old]:
        write("depend", deps=added)
    if edits.get("parent"):
        write("set_parent", parent=edits["parent"])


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
    changes = [(c["task"]["id"], (c["task"], c["edits"])) for c in plan.changes]
    # サーバーは 1 回ごとに全体の循環を検証する。全タスクの外す分を先に書けば、途中の形は
    # いつも最後の形の一部になり、組み替えの順によらず通る。
    jobs = [(name, loosen_task, args) for name, args in changes]
    jobs += [(name, change_task, args) for name, args in changes]
    jobs += [(a["key"], create, ("add_task", a["key"], a["args"])) for a in plan.adds]
    done = 0
    failed = set()
    for name, func, args in jobs:
        if name in failed:
            continue
        try:
            func(client, *args)
            done += func is not loosen_task
        except ApiError as e:
            failed.add(name)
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
    sp.add_argument(
        "--link-linear",
        action="store_true",
        help="同期の代わりに、手書きのタスクへ同じ題名の Linear の Issue の印を付ける",
    )
    sp.add_argument(
        "--pick",
        action="append",
        default=[],
        metavar="T-12=ABC-3",
        help="--link-linear で自動では決まらない組を指定する（何度でも）",
    )
    sp.add_argument(
        "--unlink-linear",
        action="append",
        metavar="T-12",
        help="同期の代わりに Linear の印を外す（何度でも。all なら全部）",
    )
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
    if args.pick and not args.link_linear:
        raise SystemExit("--pick は --link-linear と一緒に使ってください")
    if args.unlink_linear and args.link_linear:
        raise SystemExit("--unlink-linear と --link-linear は同時に使えません")
    picks = parse_picks(args.pick)
    settings = load_settings(Path(os.path.expanduser(args.config or DEFAULT_CONFIG)))

    def work(apply: bool) -> tuple[dict, str, bool]:
        if args.unlink_linear:
            return execute_unlink(root, settings, args.unlink_linear, apply=apply)
        if args.link_linear:
            return execute_link(root, settings, picks, apply=apply)
        return execute(root, settings, apply=apply)

    if args.apply:
        with single_run():
            return work(True)
    return work(False)


def connect(config: dict):
    from .api import Client

    if config["source"] != "api":
        raise SystemExit('同期は source = "api" で使ってください')
    client = Client(config)
    client.sync = True
    return client


def execute_link(
    root: Path, settings: Settings, picks: dict[str, str], *, apply: bool
) -> tuple[dict, str, bool]:
    if settings.linear is None:
        raise SystemExit("同期の設定に [linear] がありません")
    try:
        issues, errors = read_linear(settings.linear)
    except ReadError as e:
        raise SystemExit(str(e)) from e
    if errors:
        # 読めなかった Issue が同じ題名の候補かもしれないので、一部だけでは決めない。
        raise SystemExit("\n".join([*errors, "全部を読めるまで対応付けません"]))

    def planned(client) -> LinkPlan:
        return make_link_plan(issues, client.request("/api/tasks?all=true"), picks)

    if not apply:
        return report_link(planned(connect(configuration(root))), False, 0)
    with write_lock(root) as config:
        client = connect(config)
        link = planned(client)
        return report_link(link, True, apply_plan(client, settings, link.plan, set()))


def report_link(link: LinkPlan, apply: bool, written: int) -> tuple[dict, str, bool]:
    errors = link.plan.errors
    data = {
        "applied": apply,
        "ok": not errors,
        "counts": {
            "link": len(link.links),
            "undecided": len(link.undecided),
            "already": link.already,
            "unmatched": link.unmatched,
            "written": written,
        },
        "link": link.links,
        "undecided": link.undecided,
        "errors": errors,
    }
    lines = []
    for x in link.links:
        lines.append(f"~ {x['id']:<6} {x['issue']:<9} {x['title']}")
        for key, (old, new) in x["differs"].items():
            lines.append(f"    {key} が違います: {old or '（なし）'} / Linear {new or '（なし）'}")
        if x["due_before_start"]:
            lines.append("    Linear の期限が roadmap の開始日より前です（同期では写しません）")
    for x in link.undecided:
        lines.append(f"? {x['issue']:<9} {x['title']}（候補 {' '.join(x['tasks'])}）")
    lines += [f"! {e}" for e in errors]
    lines.append(
        f"印を付ける {len(link.links)} 件、決められない {len(link.undecided)} 件、"
        f"印あり {link.already} 件、手書きのタスクなし {link.unmatched} 件"
    )
    lines.append(
        f"書き込み済み {written} 件" if apply else "dry-run です。書き込むには --apply を付けます"
    )
    return data, "\n".join(lines), not errors


def execute_unlink(root: Path, settings: Settings, ids: list[str], *, apply: bool):
    """Issue を削除したときや Linear をやめるときに、印を外して roadmap で変えられるようにする。"""

    def planned(client) -> Plan:
        plan = Plan()
        tasks = {t["id"]: t for t in client.request("/api/tasks?all=true")}
        linked = [t for t in tasks if linear_mark(tasks[t])]
        chosen = linked if ids == ["all"] else ids
        if wrong := [t for t in chosen if t not in linked]:
            raise SystemExit(f"Linear の印がないタスクです: {' '.join(wrong)}")
        for tid in dict.fromkeys(chosen):
            task = tasks[tid]
            # notes は空にできないので、どの Issue だったかを残す。
            line = f"Linear から切り離し: {linear_key(task)}"
            notes = LINEAR_RE.sub(line, task["notes"])
            plan.changes.append({"task": task, "edits": {"notes": notes}})
        return plan

    if not apply:
        return report(planned(connect(configuration(root))), settings, False, 0)
    with write_lock(root) as config:
        client = connect(config)
        plan = planned(client)
        return report(plan, settings, True, apply_plan(client, settings, plan, set()))


def execute(root: Path, settings: Settings, *, apply: bool) -> tuple[dict, str, bool]:
    def planned(client) -> Plan:
        tasks = client.request("/api/tasks?all=true")
        return make_plan(settings, src, tasks, datetime.now().timestamp())

    client = connect(configuration(root))
    known = {x["id"] for x in client.request("/api/initiatives")}
    wanted = {r["initiative"] for r in settings.routes}
    if settings.linear and settings.linear.enabled:
        wanted |= set(settings.linear.projects.values())
    if missing := wanted - known:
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
    if plan.linear:
        data["linear"] = asdict(plan.linear)
    lines = []
    for a in plan.adds:
        t = a["args"]
        lines.append(f"+ {t['initiative']:<20} {t['status']:<11} {t['title']}")
        if t.get("blocked_reason"):
            lines.append(f"    [止: {t['blocked_reason']}]")
    for c in plan.changes:
        lines.append(f"~ {c['task']['id']:<6} {c['task']['title']}")
        for key, value in c["edits"].items():
            if key == "depends_on":
                old = " ".join(c["task"].get(key) or []) or "（なし）"
                lines.append(f"    {key}: {old} → {' '.join(value) or '（なし）'}")
                continue
            old = "" if key == "links" else f"{c['task'].get(key) or '（なし）'} → "
            shown = " ".join(value) if key == "links" else value or "（なし）"
            lines.append(f"    {key}: {old}{shown}")
    for m in plan.matched:
        lines.append(f"= {m['id']:<6} 手書き {m['status']} / 同期元 {m['source']}: {m['title']}")
    lines += [f"- 写さない: {why} {n} 件" for why, n in plan.skipped.items()]
    if info := plan.linear:
        for rows, text in (
            (info.stale, "Item は終わったのに Issue が開いています"),
            (info.open_items, "Issue は終わったのに Item が動いています"),
        ):
            for x in rows:
                items = " ".join(f"#{n}" for n in x["items"])
                lines.append(f"* {x['issue']}（{x['id'] or '追加'}）: {text}（Item {items}）")
        lines += [f"* {x}" for x in info.notices]
        lines.append(
            f"Linear: 保管していない Issue {'不明' if info.unarchived is None else info.unarchived} 件、"
            f"Issue のタスクに合流した Item {info.joined} 件、"
            f"Linear に無い手書きの動いているタスク {info.handwritten} 件"
        )
    lines += [f"! {e}" for e in plan.errors]
    lines.append(
        f"追加 {len(plan.adds)} 件（うち未分類 {unclassified} 件）、変更 {len(plan.changes)} 件、"
        f"変更なし {plan.unchanged} 件、手書きのタスクがあり写さない {len(plan.matched)} 件"
    )
    lines.append(
        f"書き込み済み {written} 件" if apply else "dry-run です。書き込むには --apply を付けます"
    )
    return data, "\n".join(lines), not plan.errors

"""同期の計画と読み書き。Item・PR・取り組みの名前はすべて架空。"""

import fcntl
import json
from dataclasses import replace
from datetime import UTC, date, datetime
from pathlib import Path

import pytest

from roadmap import api, cli, sync

NOW = datetime(2027, 1, 20, tzinfo=UTC).timestamp()
OLD = datetime(2027, 1, 10, tzinfo=UTC).timestamp()
SETTINGS = sync.Settings(
    item_command=["example-items"],
    owners=["example-owner"],
    unclassified="unclassified",
    since=date(2027, 1, 1),
    completed_since=None,
    exclude_bots=set(),
    exclude_repos={"example-owner/sandbox"},
    routes=[
        {
            "initiative": "garden",
            "repos": ["example-owner/garden"],
            "bots": [],
            "chats": ["庭の相談"],
            "titles": [],
        },
        {
            "initiative": "bookshelf",
            "repos": ["example-owner/books"],
            "bots": ["bot-books"],
            "chats": [],
            "titles": [],
        },
    ],
)


def raw_item(uid="u1", number=1, status="in_progress", prs=(), **over):
    return {
        "uid": uid,
        "number": number,
        "owner": {"botId": "bot-1", "name": "庭係"},
        "title": f"作業 {uid}",
        "status": status,
        "chat": {"id": "chat-1", "title": "Home"},
        "links": [{"kind": "pr", "ref": ref, "pr": None} for ref in prs],
        "wait": None,
        "question": None,
        "closedAt": 1_799_900_000_000 if status in ("done", "canceled") else None,
        **over,
    }


def item(*args, **kwargs):
    return sync.parse_item(raw_item(*args, **kwargs))


def pr(
    n=1, repo="example-owner/garden", state="OPEN", draft=False, created=OLD, bot=False, closed=None
):
    url = f"https://github.com/{repo}/pull/{n}"
    return sync.Pr(f"PR_{n}", f"{repo}#{n}", url, f"変更 {n}", state, draft, created, closed, bot)


def source(items=(), prs=(), **over):
    return sync.Source(items=list(items), open_prs={p.ref: p for p in prs}, **over)


def plan(src, tasks=(), found=None, settings=SETTINGS):
    return sync.make_plan(settings, src, list(tasks), NOW, read_prs=lambda ids: found or {})


def stored(added, tid="T-1", **over):
    """計画の追加を、サーバーが保存した後の形にする。"""
    args = {k: v for k, v in added["args"].items() if k != "completed"}
    return {"id": tid, "version": 1, "blocked_reason": None, "links": [], **args, **over}


def manual(tid="T-9", status="todo", title="手書き", links=()):
    return {
        "id": tid,
        "version": 1,
        "title": title,
        "status": status,
        "initiative": "garden",
        "links": list(links),
        "blocked_reason": None,
        "notes": None,
    }


# --- 状態の対応 ---


@pytest.mark.parametrize(
    ("status", "over", "want", "reason"),
    [
        ("planned", {}, "todo", None),
        ("in_progress", {}, "in_progress", None),
        ("waiting", {"wait": {"text": "種の\n到着"}}, "in_progress", "同期: 種の 到着"),
        ("waiting", {}, "in_progress", "同期: 外部の待ち"),
        (
            "needs_you",
            {"question": {"text": "長い経緯", "decisions": [{"question": "植えますか？"}]}},
            "in_progress",
            "同期: 返事待ち: 植えますか？",
        ),
        ("needs_you", {}, "in_progress", "同期: 返事待ち"),
        ("done", {}, "done", None),
        ("canceled", {}, "canceled", None),
    ],
)
def test_item_status_mapping(status, over, want, reason):
    args = plan(source([item(status=status, **over)])).adds[0]["args"]
    assert args["status"] == want
    assert args.get("blocked_reason") == reason
    assert ("completed" in args) == (want in ("done", "canceled"))


@pytest.mark.parametrize(("draft", "want"), [(False, "in_review"), (True, "in_progress")])
def test_in_progress_item_is_in_review_while_its_pr_is_ready(draft, want):
    src = source([item(prs=["example-owner/garden#1"])], [pr(1, draft=draft)])
    [added] = plan(src).adds
    assert added["args"]["status"] == want
    assert added["args"]["links"] == ["https://github.com/example-owner/garden/pull/1"]


@pytest.mark.parametrize(
    ("state", "draft", "want"),
    [
        ("OPEN", False, "in_review"),
        ("OPEN", True, "in_progress"),
        ("MERGED", False, "done"),
        ("CLOSED", False, "canceled"),
    ],
)
def test_pr_status_mapping(state, draft, want):
    assert sync.pr_status(pr(state=state, draft=draft)) == want


def test_unknown_item_status_is_an_error():
    with pytest.raises(ValueError, match="知らない状態"):
        item(status="paused")


def test_pr_attached_to_dispatch_is_linked_once():
    links = [
        {"kind": "pr", "ref": "Example-Owner/garden#1", "pr": None},
        {"kind": "dispatch", "ref": "ctx", "pr": {"ref": "example-owner/garden#1"}},
        {"kind": "url", "ref": "https://example.com"},
    ]
    assert list(item(links=links).prs) == ["example-owner/garden#1"]


# --- 重複しない・手書きを壊さない ---


def test_second_run_changes_nothing():
    src = source(
        [
            item("u1", 1, prs=["example-owner/garden#1"]),
            item("u2", 2, "waiting", wait={"text": "雨"}),
            item("u3", 3, "done"),
        ],
        [pr(1), pr(2)],
    )
    first = plan(src)
    assert len(first.adds) == 4
    tasks = [stored(a, f"T-{n}") for n, a in enumerate(first.adds, 1)]
    second = plan(src, tasks)
    assert (second.adds, second.changes, second.unchanged) == ([], [], 4)


@pytest.mark.parametrize("link", ["", "/files", "#issuecomment-1"])
def test_manual_task_with_same_pr_is_left_alone(link):
    task = manual(links=[f"https://github.com/example-owner/garden/pull/1{link}"])
    src = source([item(prs=["example-owner/garden#1"])], [pr(1)])
    result = plan(src, [task])
    assert result.adds == result.changes == []
    assert [m["id"] for m in result.matched] == ["T-9"]


def test_manual_task_with_same_title_is_left_alone():
    result = plan(source([item("u1")]), [manual(title="作業 u1")])
    assert result.adds == result.changes == []


def test_open_item_is_added_when_manual_task_is_closed():
    link = "https://github.com/example-owner/garden/pull/1"
    task = manual(status="done", links=[link])
    open_item = plan(source([item(prs=["example-owner/garden#1"])]), [task])
    assert len(open_item.adds) == 1 and open_item.changes == []
    done_item = plan(source([item(status="done", prs=["example-owner/garden#1"])]), [task])
    assert done_item.adds == done_item.changes == []


def test_manual_pr_link_blocks_pr_only_task():
    task = manual(links=["https://github.com/example-owner/garden/pull/1"])
    assert plan(source(prs=[pr(1)]), [task]).adds == []


def test_updates_follow_item_but_keep_human_edits():
    [added] = plan(source([item()])).adds
    task = stored(
        added, initiative="bookshelf", blocked_reason="人が書いた理由", links=["https://e.example"]
    )
    renamed = item(title="新しい題名", prs=["example-owner/garden#1"])
    [change] = plan(source([renamed]), [task]).changes
    # 取り組みと人の待ちの理由はそのまま、リンクは足すだけ。
    assert change["edits"] == {
        "title": "新しい題名",
        "links": ["https://github.com/example-owner/garden/pull/1"],
    }


def test_wait_reason_is_cleared_and_server_clears_it_on_close():
    [added] = plan(source([item(status="waiting")])).adds
    task = stored(added)
    [resumed] = plan(source([item()]), [task]).changes
    assert resumed["edits"] == {"blocked_reason": None}
    [closed] = plan(source([item(status="done")]), [task]).changes
    assert "blocked_reason" not in closed["edits"]


# --- 振り分け ---


def test_routes_and_unclassified():
    def initiative(**kwargs):
        return plan(source([item(**kwargs)])).adds[0]["args"]["initiative"]

    assert initiative(prs=["example-owner/garden#1"]) == "garden"
    assert initiative(chat={"id": "c", "title": "庭の相談"}) == "garden"
    assert (
        initiative(owner={"botId": "bot-books", "name": "x"}, prs=["example-owner/garden#1"])
        == "bookshelf"
    )
    assert initiative() == "unclassified"
    # 行き先が割れたら決めない。
    assert initiative(prs=["example-owner/garden#1", "example-owner/books#2"]) == "unclassified"


def test_only_unclassified_tasks_move_to_a_decided_initiative():
    [added] = plan(source([item()])).adds
    routed = source([item(chat={"id": "c", "title": "庭の相談"})])
    [change] = plan(routed, [stored(added)]).changes
    assert change["edits"] == {"initiative": "garden"}
    assert plan(routed, [stored(added, initiative="bookshelf")]).changes == []


# --- PR だけのタスク ---


def test_only_old_enough_human_prs_are_added():
    src = source(
        prs=[
            pr(1),
            pr(2, bot=True),
            pr(3, repo="example-owner/sandbox"),
            pr(4, created=NOW - 3600),
            pr(5, created=datetime(2026, 12, 1, tzinfo=UTC).timestamp()),
        ]
    )
    assert [a["key"] for a in plan(src).adds] == ["github-pr:PR_1"]


def test_item_adopts_pr_only_task_and_closes_leftover():
    first = plan(source(prs=[pr(1), pr(2)]))
    tasks = [stored(a, f"T-{n}") for n, a in enumerate(first.adds, 1)]
    src = source([item(prs=["example-owner/garden#1", "example-owner/garden#2"])], [pr(1), pr(2)])
    result = plan(src, tasks)
    assert result.adds == []
    edits = {c["task"]["id"]: c["edits"] for c in result.changes}
    assert edits["T-1"]["title"] == "作業 u1"
    assert edits["T-1"]["notes"].endswith("\n同期元: item:u1\nItem #1（庭係）")
    assert edits["T-2"]["status"] == "canceled"
    assert edits["T-2"]["notes"].endswith("\n統合先: item:u1")
    # 引き継いだ後の次の実行でも同じタスクに落ち着く。
    again = plan(src, saved(tasks, result))
    assert again.adds == again.changes == []


def saved(tasks, result):
    """計画の変更を、サーバーが保存した後の形にする。"""
    edits = {c["task"]["id"]: c["edits"] for c in result.changes}
    out = []
    for task in tasks:
        edit = dict(edits.get(task["id"], {}))
        links = [*task["links"], *edit.pop("links", [])]
        edit.pop("completed", None)
        out.append({**task, **edit, "links": links})
    return out + [stored(a, f"T-{len(out) + n}") for n, a in enumerate(result.adds, 1)]


def pr_only_tasks(*prs):
    result = plan(source(prs=prs))
    return [stored(a, f"T-{n}") for n, a in enumerate(result.adds, 1)]


@pytest.mark.parametrize("has_task", [True, False])
def test_link_added_by_human_does_not_tie_pr_task_to_another_item(has_task):
    other = item(prs=["example-owner/garden#2"])
    src = source([other], [pr(1), pr(2)])
    tasks = saved([], plan(source([other], [pr(2)]))) if has_task else []
    [mine] = pr_only_tasks(pr(1))
    mine |= {"id": "T-9", "links": [*mine["links"], *other.prs.values()]}
    result = plan(src, [*tasks, mine])
    assert result.changes == []
    assert [a["key"] for a in result.adds] == ([] if has_task else ["item:u1"])


@pytest.mark.parametrize("left", [[], ["example-owner/garden#3"]])
def test_adopted_task_stays_with_item_after_pr_is_unlinked(left):
    tasks = pr_only_tasks(pr(1))
    linked = source([item(prs=["example-owner/garden#1", *left])], [pr(1)])
    tasks = saved(tasks, plan(linked, tasks))
    assert tasks[0]["title"] == "作業 u1"
    result = plan(source([item(prs=left)], [pr(1)]), tasks)
    # 開いた PR が外れたので状態だけが Item に戻る。題名は戻らず、二重にも足さない。
    assert result.adds == []
    assert [c["edits"] for c in result.changes] == [{"status": "in_progress"}]


def test_adopted_and_merged_tasks_stay_when_item_disappears():
    tasks = pr_only_tasks(pr(1), pr(2))
    both = ["example-owner/garden#1", "example-owner/garden#2"]
    tasks = saved(tasks, plan(source([item(prs=both)], [pr(1), pr(2)]), tasks))
    assert [t["status"] for t in tasks] == ["in_review", "canceled"]
    merged = {f"PR_{n}": pr(n, state="MERGED") for n in (1, 2)}
    for src in (source(prs=[pr(1), pr(2)]), source()):
        result = plan(src, tasks, found=merged)
        assert result.adds == result.changes == result.errors == []


def test_pr_only_task_follows_merge_and_ignores_unreadable_pr():
    [added] = plan(source(prs=[pr(1)])).adds
    task = stored(added)
    merged = plan(source(), [task], found={"PR_1": pr(1, state="MERGED")})
    assert merged.changes[0]["edits"] == {"status": "done"}
    missing = plan(source(), [task])
    assert missing.changes == [] and "T-1 の PR を読めない" in missing.errors[0]


# --- 読み取りの失敗 ---


def test_partial_item_read_does_not_close_or_add_prs():
    [added] = plan(source([item()])).adds
    [pr_added] = plan(source(prs=[pr(1)])).adds
    tasks = [stored(added), stored(pr_added, "T-2")]
    src = source([item("u2", 2)], [pr(2)], items_ok=False, errors=["庭係: 失敗"])
    result = plan(src, tasks)
    assert [a["key"] for a in result.adds] == ["item:u2"]
    assert result.changes == [] and result.errors == ["庭係: 失敗"]


def test_partial_item_read_postpones_adoption():
    [added] = plan(source(prs=[pr(1)])).adds
    src = source([item(prs=["example-owner/garden#1"])], [pr(1)], items_ok=False)
    result = plan(src, [stored(added)])
    assert result.adds == result.changes == []


def test_failed_pr_read_keeps_review_state():
    src = source([item(prs=["example-owner/garden#1"])], [pr(1)])
    task = stored(plan(src).adds[0])
    assert task["status"] == "in_review"
    failed = source(src.items, prs_ok=False, errors=["GitHub"])
    assert plan(failed, [task]).changes == []


def test_item_missing_from_source_is_not_changed():
    [added] = plan(source([item()])).adds
    result = plan(source(), [stored(added)])
    assert result.adds == result.changes == []


def pages(monkeypatch, responses):
    calls = []

    def run(command):
        calls.append(command)
        return responses.pop(0)

    monkeypatch.setattr(sync, "run_json", run)
    return calls


def listing(items, total, cursor=None):
    result = {"items": items, "counts": {"in_progress": total}}
    return {"ok": True, "result": result | ({"nextCursor": cursor} if cursor else {})}


def test_read_bot_follows_cursor(monkeypatch):
    calls = pages(
        monkeypatch,
        [listing([raw_item("a", 1)], 2, "next"), listing([raw_item("b", 2)], 2)],
    )
    items, errors = sync.read_bot(["example-items"], "bot-1")
    assert [i.uid for i in items] == ["a", "b"] and errors == []
    assert calls[1][-3:] == ["--cursor", "next", "--json"]


def test_read_bot_reports_items_lost_or_malformed(monkeypatch):
    pages(monkeypatch, [listing([raw_item("a", 1), raw_item("b", 2, "paused")], 3)])
    items, errors = sync.read_bot(["example-items"], "bot-1")
    assert [i.uid for i in items] == ["a"] and len(errors) == 2


def test_read_source_continues_after_one_bot_fails(monkeypatch):
    bots = [{"id": "bot-1", "name": "庭係"}, {"id": "bot-2", "name": "本棚係"}]
    pages(
        monkeypatch,
        [
            {"ok": True, "result": {"bots": bots, "unreachable": []}},
            {"ok": False, "error": {"message": "内部の文"}},
            listing([raw_item("a", 1)], 1),
            {"errors": [{"message": "内部の文"}]},
        ],
    )
    src = sync.read_source(SETTINGS)
    assert len(src.items) == 1 and not src.items_ok and not src.prs_ok
    assert len(src.errors) == 2 and "内部の文" not in "".join(src.errors)


def test_open_prs_skip_archived_and_treat_unknown_author_as_bot(monkeypatch):
    def node(n, author):
        return {
            "id": f"PR_{n}",
            "number": n,
            "title": "変更",
            "url": f"https://github.com/example-owner/garden/pull/{n}",
            "isDraft": False,
            "state": "OPEN",
            "createdAt": "2027-01-10T00:00:00Z",
            "closedAt": None,
            "author": author,
        }

    def repo(archived, nodes):
        return {
            "nameWithOwner": "example-owner/garden",
            "isArchived": archived,
            "pullRequests": {"pageInfo": {"hasNextPage": False}, "nodes": nodes},
        }

    human = {"__typename": "User"}
    page = {
        "pageInfo": {"hasNextPage": False, "endCursor": None},
        "nodes": [
            repo(True, [node(9, human)]),
            repo(False, [node(1, human), node(2, {"__typename": "Bot"}), node(3, None)]),
        ],
    }
    pages(monkeypatch, [{"data": {"repositoryOwner": {"repositories": page}}}])
    assert [(p.id, p.bot) for p in sync.read_open_prs("example-owner")] == [
        ("PR_1", False),
        ("PR_2", True),
        ("PR_3", True),
    ]


# --- 書き込みとコマンド ---


class FakeClient:
    """Hub と同じく、操作 ID の再送・中止・版の照合をする偽の API。"""

    def __init__(self, config=None):
        self.tasks = {}
        self.ops = {}
        self.calls = []
        self.fail = {}

    def request(self, path):
        if path == "/api/initiatives":
            return [{"id": x} for x in ("garden", "bookshelf")]
        return [dict(t) for t in self.tasks.values()]

    def write(self, op, args, op_id=None):
        self.calls.append((op, args))
        if error := self.fail.pop(op, None):
            raise error
        if op_id in self.ops:
            if self.ops[op_id] == "aborted":
                raise refused(409, "op_aborted")
            sent, result = self.ops[op_id]
            if sent != (op, args):
                raise refused(409, "op_id_reused")
            return result
        sent = (op, args)
        if op == "add_initiative":
            return args
        if op == "add_task":
            args = {k: v for k, v in args.items() if k != "completed"}
            task = {"id": f"T-{len(self.tasks) + 1}", "version": 1, "links": [], **args}
        else:
            task = dict(self.tasks[args["id"]])
            if task["version"] != args["version"]:
                raise refused(409, "version_conflict")
            task["version"] += 1
            if op == "block":
                task["blocked_reason"] = args["reason"]
            elif op == "unblock":
                task["blocked_reason"] = None
            elif op == "link":
                task["links"] = [*task["links"], *args["urls"]]
            else:
                task |= {k: v for k, v in args.items() if k not in ("id", "version")}
        self.tasks[task["id"]] = task
        if op_id:
            self.ops[op_id] = (sent, task)
        return task


def refused(status, error):
    e = api.ApiError("断られました")
    e.status, e.error = status, error
    return e


@pytest.fixture
def command(tmp_path, monkeypatch, capsys):
    client = FakeClient()
    monkeypatch.setattr(api, "Client", lambda config: client)
    monkeypatch.setenv("ROADMAP_ROOT", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    (tmp_path / "roadmap.toml").write_text(
        'source = "api"\napi_url = "https://roadmap.example.com"\n'
    )
    settings = tmp_path / "sync.toml"
    settings.write_text(Path("sample/sync.example.toml").read_text())
    state = {"client": client, "source": source([item("u1", 1), item("u2", 2, "waiting")])}
    monkeypatch.setattr(sync, "read_source", lambda settings: state["source"])

    def invoke(*args):
        code = 0
        try:
            cli.main(["sync", "--config", str(settings), "--json", *args])
        except SystemExit as e:
            code = e.code
        out = capsys.readouterr().out
        return code, json.loads(out) if out else None

    state["run"] = invoke
    return state


def test_default_is_dry_run(command):
    code, data = command["run"]()
    assert code == 0 and data["applied"] is False
    assert data["counts"]["add"] == 2 and data["counts"]["unclassified"] == 2
    assert command["client"].calls == []


def test_apply_twice_adds_once_and_creates_unclassified(command):
    code, data = command["run"]("--apply")
    assert code == 0 and data["counts"]["written"] == 2
    client = command["client"]
    assert client.calls[0][0] == "add_initiative"
    count = len(client.calls)
    code, data = command["run"]("--apply")
    assert code == 0 and data["counts"]["add"] == data["counts"]["change"] == 0
    assert len(client.calls) == count


def test_apply_updates_in_version_order(command):
    command["run"]("--apply")
    changed = item("u2", 2, title="新しい題名", prs=["example-owner/garden#1"])
    command["source"] = source([item("u1", 1, "done"), changed], [pr(1)])
    code, _ = command["run"]("--apply")
    tasks = command["client"].tasks
    assert code == 0 and tasks["T-1"]["status"] == "done"
    assert (tasks["T-2"]["title"], tasks["T-2"]["status"]) == ("新しい題名", "in_review")
    assert tasks["T-2"]["blocked_reason"] is None and tasks["T-2"]["initiative"] == "garden"
    assert command["run"]()[1]["counts"]["change"] == 0


def test_partial_read_exits_nonzero_but_writes_what_was_read(command):
    command["source"].errors.append("庭係: 失敗")
    code, data = command["run"]("--apply")
    assert code == 1 and data["ok"] is False and data["counts"]["written"] == 2


def test_confirmed_refusal_continues_and_uncertain_failure_stops(command):
    client = command["client"]
    client.fail["add_task"] = refused(400, "invalid")
    code, data = command["run"]("--apply")
    assert code == 1 and data["counts"]["written"] == 1
    client.tasks.clear()
    client.ops.clear()
    client.fail["add_task"] = SystemExit("API と通信できません")
    code, data = command["run"]("--apply")
    assert code == 1 and data["counts"]["written"] == 0 and client.tasks == {}


def test_aborted_operation_uses_next_id_and_replay_does_not_duplicate():
    client = FakeClient()
    args = {"title": "作業", "initiative": "garden", "status": "todo"}
    sync.create(client, "add_task", "item:u1", args)
    sync.create(client, "add_task", "item:u1", args)
    with pytest.raises(api.ApiError) as raised:
        sync.create(client, "add_task", "item:u1", {**args, "title": "変わった題名"})
    assert raised.value.error == "op_id_reused" and len(client.tasks) == 1
    [op_id] = client.ops
    client.ops[op_id] = "aborted"
    sync.create(client, "add_task", "item:u1", args)
    assert len(client.ops) == 2


def test_second_apply_is_refused_while_first_is_running(command, tmp_path):
    lock = tmp_path / ".local/state/roadmap/sync.lock"
    lock.parent.mkdir(parents=True)
    with lock.open("a") as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        code, _ = command["run"]("--apply")
        assert "ほかの同期" in code and command["client"].calls == []
        assert command["run"]()[0] == 0  # dry-run は止めない
    assert command["run"]("--apply")[0] == 0


def test_failed_unclassified_initiative_is_reported(command):
    command["client"].fail["add_initiative"] = refused(409, "conflict")
    code, data = command["run"]("--apply")
    assert code == 1 and data["counts"]["written"] == 0 and len(data["errors"]) == 1
    assert command["run"]("--apply")[1]["counts"]["written"] == 2


# --- 完了日と completed_since ---


def at(day, hour=0):
    return datetime(2027, 1, day, hour).timestamp()


def test_closing_uses_original_dates():
    [item_added] = plan(source([item()])).adds
    [pr_added] = plan(source(prs=[pr(1)])).adds
    tasks = [stored(item_added), stored(pr_added, "T-2")]
    done = item(status="done", closedAt=at(12) * 1000)
    result = plan(source([done]), tasks, found={"PR_1": pr(1, state="MERGED", closed=at(13))})
    assert [c["edits"] for c in result.changes] == [
        {"status": "done", "completed": "2027-01-12"},
        {"status": "done", "completed": "2027-01-13"},
    ]


def test_closed_pr_task_is_not_rewritten_by_later_open_item():
    [task] = pr_only_tasks(pr(1))
    task["status"] = "done"
    result = plan(source([item(prs=["example-owner/garden#1"])]), [task])
    assert result.changes == [] and [a["key"] for a in result.adds] == ["item:u1"]


def test_completed_since_skips_only_work_finished_before_it():
    def done(uid, n, day, hour, status="done"):
        return item(uid, n, status, closedAt=at(day, hour) * 1000)

    items = [
        done("before", 1, 15, 8),
        done("exact", 2, 15, 9),
        done("after", 3, 16, 0, "canceled"),
        item("open", 4),
    ]
    finished = pr(1, state="MERGED", closed=at(16))
    src = source(items, [pr(2)], finished_prs={finished.ref: finished})
    settings = replace(SETTINGS, completed_since=at(15, 9))
    result = plan(src, settings=settings)
    assert {a["key"]: a["args"].get("completed") for a in result.adds} == {
        "item:exact": "2027-01-15",
        "item:after": "2027-01-16",
        "item:open": None,
        "github-pr:PR_1": "2027-01-16",
        "github-pr:PR_2": None,
    }
    assert len(plan(source(items, [pr(2)])).adds) == 5  # 未指定なら前のまま


def test_completed_since_still_updates_synced_task():
    [added] = plan(source([item()])).adds
    done = source([item(status="done", closedAt=at(12) * 1000)])
    settings = replace(SETTINGS, completed_since=at(15))
    [change] = plan(done, [stored(added)], settings=settings).changes
    assert change["edits"]["status"] == "done"


def test_finished_prs_are_read_only_with_completed_since(monkeypatch):
    queries = []
    monkeypatch.setattr(sync, "read_items", lambda *args: {"bots": []})
    monkeypatch.setattr(sync, "read_open_prs", lambda owner: [])

    def search(query, *variables):
        queries.append(variables)
        return {"search": {"issueCount": 0, "pageInfo": {"hasNextPage": False}, "nodes": []}}

    monkeypatch.setattr(sync, "graphql", search)
    assert sync.read_source(SETTINGS).prs_ok and queries == []
    recent = datetime.now().timestamp() - 3600
    sync.read_source(replace(SETTINGS, completed_since=recent))
    sync.read_source(replace(SETTINGS, completed_since=0))
    assert all("user:example-owner closed:>=" in q[1] for q in queries) and len(queries) == 2
    assert "1970" not in queries[1][1]  # 古い指定でも 30 日前まで


def test_partial_graphql_response_is_an_error(monkeypatch):
    monkeypatch.setattr(sync, "run_json", lambda command: {"data": {"x": 1}, "errors": [{}]})
    with pytest.raises(sync.ReadError):
        sync.graphql("query")
    assert sync.graphql("query", partial=True) == {"x": 1}


# --- 設定 ---


@pytest.mark.parametrize(
    ("value", "want"),
    [
        ("2027-01-15", datetime(2027, 1, 15).timestamp()),
        ("2027-01-15T09:00:00", datetime(2027, 1, 15, 9).timestamp()),
        ("2027-01-15T09:00:00Z", datetime(2027, 1, 15, 9, tzinfo=UTC).timestamp()),
        ('"2027-01-15"', None),
        ("09:00:00", None),
    ],
)
def test_completed_since_setting(tmp_path, value, want):
    path = tmp_path / "sync.toml"
    path.write_text(
        f'item_command = ["x"]\nowners = ["a"]\nsince = 2027-01-01\ncompleted_since = {value}'
    )
    if want is None:
        with pytest.raises(SystemExit, match="completed_since"):
            sync.load_settings(path)
    else:
        assert sync.load_settings(path).completed_since == want


def test_sample_settings_are_valid():
    settings = sync.load_settings(Path("sample/sync.example.toml"))
    assert settings.unclassified == "unclassified" and len(settings.routes) == 2


@pytest.mark.parametrize(
    "text",
    [
        "",
        'owners = ["a"]\nsince = 2027-01-01',
        'item_command = ["x"]\nowners = ["a"]',
        'item_command = ["x"]\nowners = ["a"]\nsince = "2027-01-01"',
        'item_command = ["x"]\nowners = ["a"]\nsince = 2027-01-01\nunknown = 1',
        'item_command = ["x"]\nowners = "a"\nsince = 2027-01-01',
        'item_command = ["x"]\nowners = ["a"]\nsince = 2027-01-01\n[[routes]]\ninitiative = "x"',
        'item_command = ["x"]\nowners = ["a"]\nsince = 2027-01-01\n[[routes]]\nrepos = ["a/b"]',
    ],
)
def test_invalid_settings_stop(tmp_path, text):
    path = tmp_path / "sync.toml"
    path.write_text(text)
    with pytest.raises(SystemExit, match="同期の設定"):
        sync.load_settings(path)


# --- Linear ---

LINEAR = sync.LinearSettings(True, ["example-linear"], "ABC", {"In Review"}, {"庭": "garden"})
WITH_LINEAR = replace(SETTINGS, linear=LINEAR)


def raw_issue(n=1, kind="unstarted", state="Todo", **over):
    return {
        "id": f"issue-{n}",
        "identifier": f"ABC-{n}",
        "url": f"https://linear.app/example/issue/ABC-{n}/old-title",
        "title": f"計画 {n}",
        "state": {"type": kind, "name": state},
        "project": None,
        "dueDate": None,
        "updatedAt": "2027-01-12T03:00:00.000Z",
        **over,
    }


def issue(*args, **kwargs):
    return sync.parse_issue(raw_issue(*args, **kwargs), LINEAR.review_states)


def linear_page(*rows, meta=None, **over):
    base = {"returned": len(rows), "hasMore": False, "partial": False, "workspaceErrors": []}
    result = {"issues": list(rows), "truncated": False, "meta": base | (meta or {}), **over}
    return {"ok": True, "result": result}


def linked_task(n=1, tid="T-9", **over):
    task = manual(tid, title=f"計画 {n}", links=[f"https://linear.app/example/issue/ABC-{n}"])
    return {**task, "due": None, "notes": sync.linear_notes(issue(n)), **over}


def linear_plan(issues, tasks=(), **over):
    return plan(source(issues=issues, **over), tasks, settings=WITH_LINEAR)


@pytest.mark.parametrize(
    ("kind", "state", "want"),
    [
        ("triage", "Triage", "backlog"),
        ("backlog", "Backlog", "backlog"),
        ("unstarted", "Todo", "todo"),
        ("started", "In Progress", "in_progress"),
        ("started", "In Review", "in_review"),
        ("completed", "Done", "done"),
        ("canceled", "Canceled", "canceled"),
        ("duplicate", "Duplicate", "canceled"),
    ],
)
def test_linear_status_mapping(kind, state, want):
    assert issue(kind=kind, state=state).status == want


def test_new_issue_is_added_once_and_then_followed():
    [added] = linear_plan([issue(dueDate="2027-02-01", project={"name": "庭"})]).adds
    assert added["key"] == "linear:issue-1"
    assert added["args"] == {
        "title": "計画 1",
        "initiative": "garden",
        "status": "todo",
        "links": ["https://linear.app/example/issue/ABC-1"],
        "due": "2027-02-01",
        "notes": "同期元: linear:issue-1\nLinear ABC-1",
    }
    task = stored(added, blocked_reason="人が書いた理由", phase="実装")
    again = linear_plan([issue(dueDate="2027-02-01", project={"name": "庭"})], [task])
    assert (again.adds, again.changes, again.unchanged) == ([], [], 1)
    # 題名が変わると URL の末尾も変わるが、リンクは増えない。待ちの理由と取り組みは保つ。
    url = "https://linear.app/example/issue/ABC-1/new-title"
    done = issue(kind="completed", state="Done", title="新しい題名", url=url)
    [change] = linear_plan([done], [task]).changes
    assert change["edits"] == {
        "title": "新しい題名",
        "status": "done",
        "completed": sync.local_day(done.updated),
        "due": None,
    }


def test_missing_issue_is_never_closed():
    tasks = [linked_task(1, "T-1"), linked_task(2, "T-2", status="in_progress")]
    for issues in ([], [issue(1)]):
        result = linear_plan(issues, tasks)
        assert result.adds == result.changes == [] and result.errors == []
        assert result.skipped == {
            "Linear の一覧に無いため今のまま残すタスク": len(tasks) - len(issues)
        }


@pytest.mark.parametrize(
    "answer",
    [
        sync.ReadError("example-linear を実行できません"),
        {"ok": False, "error": {}},
        {"ok": True, "result": {"issues": None, "meta": {}}},
        {"ok": True, "result": {"issues": []}},
    ],
)
def test_unreadable_linear_changes_nothing_but_items_still_sync(monkeypatch, answer):
    result = read_and_plan(monkeypatch, answer, [linked_task()])
    assert result.changes == [] and [a["key"] for a in result.adds] == ["item:u1"]
    assert len(result.errors) == 1


@pytest.mark.parametrize(
    "over",
    [
        {"truncated": True},
        {"meta": {"hasMore": True}},
        {"meta": {"partial": True}},
        {"meta": {"returned": 2}},
        {"meta": {"workspaceErrors": [{}]}},
    ],
)
def test_truncated_linear_updates_only_what_was_read(monkeypatch, over):
    tasks = [linked_task(1, "T-1"), linked_task(2, "T-2")]
    page = linear_page(raw_issue(1, title="新しい題名"), **over)
    result = read_and_plan(monkeypatch, page, tasks)
    assert [(c["task"]["id"], c["edits"]) for c in result.changes] == [
        ("T-1", {"title": "新しい題名"})
    ]
    assert len(result.errors) == 1 and "一部" in result.errors[0]


def test_one_unreadable_issue_is_reported_and_its_task_is_kept(monkeypatch):
    page = linear_page(raw_issue(1, kind="paused"), raw_issue(2, dueDate="まだ"), raw_issue(3))
    tasks = [linked_task(n, f"T-{n}") for n in (1, 2, 3)]
    result = read_and_plan(monkeypatch, page, tasks)
    assert result.changes == [] and len(result.errors) == 2


def read_and_plan(monkeypatch, answer, tasks):
    """Item は 1 件読めて、Linear だけが answer を返すときの計画。"""

    def run_json(command):
        assert command == [
            "example-linear",
            "list-issues",
            "--team",
            "ABC",
            "--include-archived",
            "--json",
        ]
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(sync, "run_json", run_json)
    monkeypatch.setattr(sync, "read_items", lambda *args: {"bots": [{"id": "b", "name": "庭係"}]})
    monkeypatch.setattr(sync, "read_bot", lambda *args: ([item()], []))
    monkeypatch.setattr(sync, "read_open_prs", lambda owner: [])
    return plan(sync.read_source(WITH_LINEAR), tasks, settings=WITH_LINEAR)


def test_unlinked_task_with_same_title_waits_for_linking():
    closed = issue(kind="completed", state="Done")
    assert linear_plan([issue()], [manual(title="計画 1")]).adds == []
    assert linear_plan([closed], [manual(title="計画 1", status="done")]).adds == []
    # 終わった記録と同じ題名の動いている Issue は、別の作業。
    assert len(linear_plan([issue()], [manual(title="計画 1", status="done")]).adds) == 1


def test_issue_finished_before_since_is_not_added():
    old = issue(kind="completed", state="Done", updatedAt="2026-12-01T00:00:00Z")
    assert linear_plan([old]).adds == []


def test_linked_task_still_represents_items_with_the_same_pr():
    task = linked_task(links=["https://github.com/example-owner/garden/pull/1"])
    result = plan(source([item(prs=["example-owner/garden#1"])]), [task])
    assert result.adds == result.changes == [] and len(result.matched) == 1


def test_two_tasks_with_the_same_issue_are_reported():
    tasks = [linked_task(tid="T-1"), linked_task(tid="T-2")]
    result = linear_plan([issue()], tasks)
    assert result.changes == [] and len(result.errors) == 1


# --- Linear を使わない設定で今までと同じ動き ---


@pytest.mark.parametrize("linear", [None, replace(LINEAR, enabled=False)])
def test_without_linear_nothing_is_read_and_plan_is_the_same(monkeypatch, linear):
    monkeypatch.setattr(sync, "run_json", lambda command: pytest.fail("Linear を読んだ"))
    monkeypatch.setattr(sync, "read_items", lambda *args: {"bots": []})
    monkeypatch.setattr(sync, "read_open_prs", lambda owner: [pr(2)])
    settings = replace(SETTINGS, linear=linear)
    src = sync.read_source(settings)
    assert src == source(prs=[pr(2)])
    src.items = [item(prs=["example-owner/garden#1"]), item("u2", 2)]
    # 印の付いたタスクも、同じ題名の手書きのタスクも、足す・変えるの対象にしない。
    tasks = [linked_task(tid="T-8", title="作業 u2"), manual(title="計画 1")]
    result = plan(src, tasks, settings=settings)
    data, text, ok = sync.report(result, settings, False, 0)
    assert ok and data == {
        "applied": False,
        "ok": True,
        "counts": {
            "add": 2,
            "change": 0,
            "unclassified": 0,
            "unchanged": 0,
            "manual": 1,
            "written": 0,
        },
        "skipped": {},
        "manual": [{"id": "T-8", "status": "todo", "title": "作業 u2", "source": "in_progress"}],
        "add": [
            {
                "key": "item:u1",
                "args": {
                    "title": "作業 u1",
                    "initiative": "garden",
                    "status": "in_progress",
                    "links": ["https://github.com/example-owner/garden/pull/1"],
                    "notes": "同期元: item:u1\nItem #1（庭係）",
                },
            },
            {
                "key": "github-pr:PR_2",
                "args": {
                    "title": "変更 2",
                    "initiative": "garden",
                    "status": "in_review",
                    "links": ["https://github.com/example-owner/garden/pull/2"],
                    "notes": "同期元: github-pr:PR_2\nGitHub PR example-owner/garden#2",
                },
            },
        ],
        "change": [],
        "errors": [],
    }
    assert text.splitlines() == [
        "+ garden               in_progress 作業 u1",
        "+ garden               in_review   変更 2",
        "= T-8    手書き todo / 同期元 in_progress: 作業 u2",
        "追加 2 件（うち未分類 0 件）、変更 0 件、変更なし 0 件、手書きのタスクがあり写さない 1 件",
        "dry-run です。書き込むには --apply を付けます",
    ]


# --- 印付け ---


def link_plan(issues, tasks, **picks):
    return sync.make_link_plan(issues, tasks, {k.replace("_", "-"): v for k, v in picks.items()})


def test_link_marks_only_one_to_one_titles():
    tasks = [
        manual("T-1", title="計画  1") | {"notes": "前からのメモ"},
        manual("T-2", title="計画 2"),
        manual("T-3", title="計画 2"),
        manual("T-4", title="計画 3"),
        manual("T-5", title="計画 5", status="done"),
        stored({"args": {"title": "計画 6", "notes": "同期元: item:u1"}}, "T-6", status="todo"),
    ]
    # 計画 3 は Issue が 2 件、計画 5 は動いている Issue と終わった記録、計画 6 は Item のタスク。
    issues = [issue(1), issue(2), issue(3), issue(4, title="計画 3"), issue(5), issue(6)]
    result = link_plan(issues, tasks)
    [change] = result.plan.changes
    assert change["task"]["id"] == "T-1"
    assert change["edits"] == {
        "notes": "前からのメモ\n同期元: linear:issue-1\nLinear ABC-1",
    }
    assert [(x["issue"], x["tasks"]) for x in result.undecided] == [
        ("ABC-2", ["T-2", "T-3"]),
        ("ABC-3", ["T-4"]),
        ("ABC-4", ["T-4"]),
        ("ABC-5", ["T-5"]),
    ]
    assert result.unmatched == 1


def test_pick_decides_and_leftover_is_not_chosen_automatically():
    tasks = [manual("T-1", title="計画 1"), manual("T-2", title="計画 1")]
    issues = [issue(1), issue(2, title="計画 1")]
    result = link_plan(issues, tasks, T_2="ABC-1")
    assert [(x["id"], x["issue"]) for x in result.links] == [("T-2", "ABC-1")]
    assert [x["tasks"] for x in result.undecided] == [["T-1"]]
    after = [tasks[0], tasks[1] | result.plan.changes[0]["edits"]]
    again = link_plan(issues, after)
    assert again.links == [] and again.already == 1 and len(again.undecided) == 1


def test_bad_picks_stop():
    task = linked_task()
    with pytest.raises(SystemExit, match="もう同期元"):
        link_plan([issue(1), issue(2)], [task], T_9="ABC-2")
    with pytest.raises(SystemExit, match="ありません"):
        link_plan([issue(1)], [manual()], T_9="ABC-7")
    for values in (["T-1"], ["=ABC-1"], ["T-1=ABC-1", "T-1=ABC-2"], ["T-1=ABC-1", "T-2=ABC-1"]):
        with pytest.raises(SystemExit, match="--pick"):
            sync.parse_picks(values)


@pytest.fixture
def linear_command(command, tmp_path, monkeypatch):
    path = tmp_path / "sync.toml"
    path.write_text(path.read_text() + '\n[linear]\ncommand = ["example-linear"]\nteam = "ABC"\n')
    command["answer"] = linear_page(raw_issue(1, dueDate="2027-02-01"), raw_issue(2))
    monkeypatch.setattr(sync, "run_json", lambda _: command["answer"])
    for n in (1, 2):
        command["client"].tasks[f"T-{n}"] = manual(f"T-{n}", title=f"計画 {n}") | {"due": None}
    return command


def test_link_is_dry_run_by_default_and_second_apply_changes_nothing(linear_command):
    client, run = linear_command["client"], linear_command["run"]
    code, data = run("--link-linear")
    assert code == 0 and data["applied"] is False and data["counts"]["link"] == 2
    assert data["link"][0]["differs"] == {"due": [None, "2027-02-01"]}
    assert client.calls == []
    code, data = run("--link-linear", "--apply")
    assert code == 0 and data["counts"]["written"] == 2
    assert [op for op, _ in client.calls] == ["edit_task", "edit_task"]
    code, data = run("--link-linear", "--apply")
    assert code == 0 and (data["counts"]["link"], data["counts"]["already"]) == (0, 2)
    assert len(client.calls) == 2


def test_link_refuses_a_partial_read(linear_command):
    linear_command["answer"]["result"]["truncated"] = True
    code, _ = linear_command["run"]("--link-linear", "--apply")
    assert "一部" in code and linear_command["client"].calls == []


def test_pick_needs_link_linear(command):
    assert "--link-linear" in command["run"]("--pick", "T-1=ABC-1")[0]


def test_link_needs_linear_settings(command):
    assert "[linear]" in command["run"]("--link-linear")[0]


def test_due_is_set_and_cleared(command, tmp_path):
    path = tmp_path / "sync.toml"
    path.write_text(
        path.read_text() + '\n[linear]\nenabled = true\ncommand = ["x"]\nteam = "ABC"\n'
    )
    client = command["client"]
    client.tasks["T-1"] = linked_task(tid="T-1")
    command["source"] = source(issues=[issue(dueDate="2027-02-01")])
    assert command["run"]("--apply")[1]["counts"]["written"] == 1
    command["source"] = source(issues=[issue()])
    assert command["run"]("--apply")[1]["counts"]["written"] == 1
    assert [args for op, args in client.calls if op == "schedule"] == [
        {"id": "T-1", "version": 1, "due": "2027-02-01"},
        {"id": "T-1", "version": 2, "clear": ["due"]},
    ]


BASE = 'item_command = ["x"]\nowners = ["a"]\nsince = 2027-01-01\n[linear]\n'


def test_linear_is_disabled_unless_enabled(tmp_path):
    path = tmp_path / "sync.toml"
    path.write_text(BASE + 'command = ["x"]\nteam = "ABC"')
    linear = sync.load_settings(path).linear
    assert linear and not linear.enabled and linear.review_states == {"In Review"}
    assert sync.load_settings(Path("sample/sync.example.toml")).linear is None


@pytest.mark.parametrize(
    "text",
    [
        "",
        'command = ["x"]',
        'command = []\nteam = "ABC"',
        'command = ["x"]\nteam = ""',
        'command = ["x"]\nteam = "ABC"\nenabled = "yes"',
        'command = ["x"]\nteam = "ABC"\nreview_states = "In Review"',
        'command = ["x"]\nteam = "ABC"\nunknown = 1',
        'command = ["x"]\nteam = "ABC"\n[linear.projects]\n"庭" = "Garden!"',
    ],
)
def test_invalid_linear_settings_stop(tmp_path, text):
    path = tmp_path / "sync.toml"
    path.write_text(BASE + text)
    with pytest.raises(SystemExit, match="同期の設定"):
        sync.load_settings(path)

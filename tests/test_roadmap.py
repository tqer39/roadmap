import json
import os
import re
import select
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
import yaml

from roadmap import cli, store, sync
from roadmap.store import Roadmap, find_cycle, validate


@pytest.fixture
def fake_api(monkeypatch):
    from roadmap import api

    state = {
        "requests": [],
        "user_agents": [],
        "conflict": False,
        "disconnect": False,
        "applied": 0,
        "results": {},
        "task": {
            "id": "T-1",
            "initiative": "demo",
            "title": "a",
            "status": "todo",
            "version": 7,
            "updated_by": "tester",
            "updated_at": "2026-12-12T00:00:00Z",
            "depends_on": [],
            "related": [],
            "links": [],
            "phase": None,
            "parent": None,
            "notes": None,
        },
        "initiative": {
            "id": "demo",
            "title": "Demo",
            "summary": "目的",
            "status": "active",
            "version": 5,
        },
        "milestone": {
            "id": "M-3",
            "initiative": "demo",
            "name": "節目",
            "date": "2027-01-10",
            "version": 4,
            "updated_by": "tester",
            "updated_at": "2026-12-12T00:00:00Z",
        },
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            state["requests"].append((self.path, self.headers.get("Authorization"), None))
            state["user_agents"].append(self.headers.get_all("User-Agent"))
            if state.get("error"):
                status, payload = state["error"]
                self.reply(status, payload)
                return
            if state.get("malformed"):
                self.reply(200, {"wrong": "response"})
                return
            if state.get("redirect"):
                self.send_response(302)
                self.send_header("Location", state["url"] + "/redirected")
                self.end_headers()
                return
            if state.get("unauthorized"):
                self.reply(401, {"error": "unauthorized"})
                return
            if self.path == "/api/admin/maintenance":
                result = state.get("maintenance", {"mode": "open", "owner": None})
            elif self.path == "/api/initiatives":
                result = [] if state.get("new_initiative") else [state["initiative"]]
            elif self.path.startswith("/api/initiatives/"):
                result = state["initiative"]
            elif self.path == "/api/next":
                result = state.get("next_tasks", [{**state["task"], "unmet": []}])
            elif self.path == "/api/milestones":
                result = [state["milestone"]]
            elif self.path == "/api/tasks?all=true":
                result = [state["task"]]
            else:
                result = state["task"]
            self.reply(200, result)

        def do_POST(self):
            from uuid import UUID

            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            state["requests"].append((self.path, self.headers.get("Authorization"), body))
            state["sync"] = self.headers.get("Roadmap-Sync")
            state["user_agents"].append(self.headers.get_all("User-Agent"))
            if self.path.startswith("/api/admin/maintenance/"):
                mode = {"close": "closed", "open": "open", "release": "closed"}.get(
                    self.path.rsplit("/", 1)[1], "closed"
                )
                self.reply(200, {"mode": mode, "owner": body["work_id"], "queued": 0})
                return
            assert UUID(body["op_id"]).version == 4
            if state.get("write_error"):
                status, payload = state["write_error"]
                self.reply(status, payload)
                return
            if state["conflict"]:
                self.reply(409, {"error": "version_conflict", "message": "版違い"})
                return
            params = body["args"]
            if body["op_id"] in state["results"]:
                self.reply(200, state["results"][body["op_id"]])
                return
            if (
                params.get("id", "").startswith("T-")
                and params.get("version") != state["task"]["version"]
            ):
                self.reply(409, {"error": "version_conflict", "message": "版違い"})
                return
            if self.path.endswith("_milestone"):
                self.reply(200, {**state["milestone"], **params})
                return
            if self.path.endswith("edit_initiative"):
                self.reply(200, {**state["initiative"], **params})
                return
            if self.path.endswith("add_initiative"):
                self.reply(200, {"status": "active", **params})
                return
            task = {
                **state["task"],
                **{k: v for k, v in params.items() if k not in ("id", "version")},
            }
            task["version"] += 1
            state["task"] = task
            state["applied"] += 1
            state["results"][body["op_id"]] = task
            if state.get("gateway_after_apply"):
                status, payload = state["gateway_after_apply"]
                self.reply(status, payload)
                return
            if state["disconnect"]:
                state["disconnect"] = False
                if state.get("configuration_after_disconnect"):
                    state["write_error"] = (
                        503,
                        {"error": "configuration_error", "message": "認証の設定を確認してください"},
                    )
                self.close_connection = True
                return
            self.reply(200, task)

        def reply(self, status, result):
            if self.command == "POST" and state.get("drop_all_writes"):
                self.close_connection = True
                return
            if self.command == "POST" and state.get("malformed_write"):
                result = {"wrong": "response"}
            payload = result if isinstance(result, bytes) else json.dumps(result).encode()
            self.send_response(status)
            self.send_header(
                "Content-Type", "text/plain" if isinstance(result, bytes) else "application/json"
            )
            truncated = status >= 400 and state.get("truncate_error")
            self.send_header("Content-Length", str(len(payload) + (1 if truncated else 0)))
            if truncated:
                self.close_connection = True
            self.end_headers()
            self.wfile.write(payload)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    state["url"] = f"http://127.0.0.1:{server.server_port}"
    monkeypatch.setattr(api, "keychain_token", lambda url: "test-token")
    try:
        yield state
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def use_api(root, state):
    (root / "roadmap.toml").write_text(f'source = "api"\napi_url = "{state["url"]}"\n')


def test_milestones_are_listed_from_api_only(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    with pytest.raises(SystemExit, match="source = api"):
        run(monkeypatch, root, capsys, "milestones")
    use_api(root, fake_api)
    listed = run(monkeypatch, root, capsys, "milestones", "-i", "demo")
    assert listed == [
        {
            "id": "M-3",
            "initiative": "demo",
            "name": "節目",
            "date": "2027-01-10",
            "version": 4,
        }
    ]
    assert run(monkeypatch, root, capsys, "milestones", "-i", "other") == []
    with pytest.raises(SystemExit, match="M-9 がありません"):
        run(monkeypatch, root, capsys, "remove-milestone", "M-9")


def test_only_sync_marks_its_writes(tmp_path, monkeypatch, fake_api):
    """Linear が正本の欄を書ける目印は同期だけが付け、ふだんの CLI は付けない。"""
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    monkeypatch.setenv("ROADMAP_ROOT", str(root))
    cli.main(["status", "T-1", "in_progress"])
    assert fake_api["sync"] is None
    client = sync.connect({"source": "api", "api_url": fake_api["url"]})
    version = fake_api["task"]["version"]
    client.write("set_status", {"id": "T-1", "version": version, "status": "done"})
    assert fake_api["sync"] == "1"


@pytest.mark.parametrize("as_json", [True, False])
def test_next_uses_selection_response_after_task_changes(
    tmp_path, monkeypatch, capsys, fake_api, as_json
):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["task"]["status"] = "done"
    fake_api["next_tasks"] = [
        {
            **fake_api["task"],
            "status": "todo",
            "title": "再開したタスク",
            "version": 8,
            "parent": "T-9",
            "depends_on": ["T-2"],
            "waits_on": ["T-2", "T-8"],
            "unmet": [],
        }
    ]
    monkeypatch.setenv("ROADMAP_ROOT", str(root))
    cli.main(["next", *(["--json"] if as_json else [])])
    output = capsys.readouterr().out
    if as_json:
        row = json.loads(output)[0]
        assert row["status"] == "todo" and row["ready"] and not row["stuck"]
        assert row["title"] == "再開したタスク" and row["unmet_depends_on"] == []
        assert row["parent"] == "T-9" and row["depends_on"] == ["T-2"]
    else:
        assert "→" in output and "todo" in output and "再開したタスク" in output
        assert "done" not in output and "[待ち:" not in output
    assert [path for path, _, _ in fake_api["requests"]] == ["/api/next"]


@pytest.mark.parametrize(
    ("status", "code", "message"),
    [
        (409, "op_aborted", "この操作は中止になりました。新しい op_id でやり直してください"),
        (409, "op_id_reused", "この op_id はほかの操作に使われています"),
        (409, "version_conflict", "版が違います"),
        (409, "linear_managed", "Linear が正本です: https://linear.app/example/issue/ABC-1"),
        (400, "invalid", "引数が不正です"),
        (503, "maintenance", "保守中です"),
        (503, "write_failed", "書き込めませんでした。新しい op_id でやり直してください"),
    ],
)
def test_confirmed_write_errors_do_not_suggest_uncertain_retry(
    tmp_path, monkeypatch, capsys, fake_api, status, code, message
):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["write_error"] = (status, {"error": code, "message": message})
    with pytest.raises(SystemExit) as error:
        run(monkeypatch, root, capsys, "status", "T-1", "done")
    assert message in str(error.value)
    assert "--op-id" not in str(error.value) and "--expected-version" not in str(error.value)
    assert len([body for _, _, body in fake_api["requests"] if body]) == 1


@pytest.mark.parametrize("command", [("add", "demo", "b"), ("status", "T-1", "done")])
def test_configuration_error_after_lost_response_keeps_retry_identity(
    tmp_path, monkeypatch, capsys, fake_api, command
):
    import re

    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api.update(disconnect=True, configuration_after_disconnect=True)
    with pytest.raises(SystemExit) as error:
        run(monkeypatch, root, capsys, *command)
    assert "認証の設定を確認してください" in str(error.value)
    op_id = re.search(r"--op-id ([a-f0-9-]{36})", str(error.value)).group(1)
    retry = ["--op-id", op_id]
    if command[0] == "status":
        retry += ["--expected-version", "7"]
    with pytest.raises(SystemExit) as manual:
        run(monkeypatch, root, capsys, *command, *retry)
    assert op_id in str(manual.value)
    writes = [body for _, _, body in fake_api["requests"] if body]
    assert len(writes) == 3 and all(body == writes[0] for body in writes)
    fake_api["write_error"] = None
    run(monkeypatch, root, capsys, *command, *retry)
    assert fake_api["applied"] == 1


@pytest.mark.parametrize("command", [("add", "demo", "b"), ("status", "T-1", "done")])
@pytest.mark.parametrize(
    ("status", "payload"),
    [
        (502, {"error": "bad_gateway", "message": "上流の応答を失いました"}),
        (502, "Bad Gateway"),
        (502, b"Bad Gateway"),
        (503, {"error": "unavailable", "message": "ゲートウェイが応答を失いました"}),
        (504, "Gateway Timeout"),
        (504, b"Gateway Timeout"),
    ],
)
def test_gateway_after_commit_preserves_operation_for_replay(
    tmp_path, monkeypatch, capsys, fake_api, command, status, payload
):
    import re

    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["gateway_after_apply"] = (status, payload)
    with pytest.raises(SystemExit) as error:
        run(monkeypatch, root, capsys, *command)
    assert fake_api["applied"] == 1
    if isinstance(payload, bytes):
        assert "設定・権限とサーバーの状態を確認してください" in str(error.value)
        assert "JSON でない応答" not in str(error.value)
    op_id = re.search(r"--op-id ([a-f0-9-]{36})", str(error.value)).group(1)
    retry = ["--op-id", op_id]
    if command[0] == "status":
        assert "--expected-version 7" in str(error.value)
        retry += ["--expected-version", "7"]
    fake_api["gateway_after_apply"] = None
    run(monkeypatch, root, capsys, *command, *retry)
    writes = [body for _, _, body in fake_api["requests"] if body]
    assert len(writes) == 2 and writes[0] == writes[1]
    assert fake_api["applied"] == 1


@pytest.mark.parametrize(
    "command",
    [
        ("initiatives",),
        ("list",),
        ("list", "--all"),
        ("next",),
        ("show", "T-1"),
        ("show", "demo"),
        ("gantt",),
        ("validate",),
    ],
)
def test_api_reads_keep_cli_json(tmp_path, monkeypatch, capsys, fake_api, command):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    expected = run(monkeypatch, root, capsys, *command)
    use_api(root, fake_api)
    assert run(monkeypatch, root, capsys, *command) == expected
    assert fake_api["requests"]
    assert all(auth == "Bearer test-token" for _, auth, _ in fake_api["requests"])


@pytest.mark.parametrize(
    ("command", "op", "params"),
    [
        (("status", "T-1", "done"), "set_status", {"status": "done"}),
        (("block", "T-1", "待ち"), "block", {"reason": "待ち"}),
        (("unblock", "T-1"), "unblock", {}),
        (("depend", "T-1", "T-2", "--remove"), "depend", {"deps": ["T-2"], "remove": True}),
        (("parent", "T-1"), "set_parent", {}),
        (("phase", "T-1", "実装"), "set_phase", {"phase": "実装"}),
        (("phase", "T-1"), "set_phase", {}),
        (("schedule", "T-1", "--clear", "due"), "schedule", {"clear": ["due"]}),
        (("link", "T-1", "https://example.com"), "link", {"urls": ["https://example.com"]}),
        (
            ("add", "demo", "b"),
            "add_task",
            {"initiative": "demo", "title": "b", "status": "todo", "links": []},
        ),
        (
            ("add-initiative", "new", "New", "--summary", "目的"),
            "add_initiative",
            {"id": "new", "title": "New", "summary": "目的"},
        ),
        (
            ("edit-initiative", "demo", "--title", "新しい題名"),
            "edit_initiative",
            {"id": "demo", "version": 5, "title": "新しい題名"},
        ),
        (
            ("edit-initiative", "demo", "--summary", "", "--expected-version", "3"),
            "edit_initiative",
            {"id": "demo", "version": 3, "summary": ""},
        ),
        (
            ("link", "demo", "https://example.com"),
            "link",
            {"id": "demo", "urls": ["https://example.com"]},
        ),
        (
            ("add-milestone", "demo", "公開", "2027-01-15"),
            "add_milestone",
            {"initiative": "demo", "name": "公開", "date": "2027-01-15"},
        ),
        (
            ("edit-milestone", "M-3", "--date", "2027-02-01"),
            "edit_milestone",
            {"id": "M-3", "version": 4, "date": "2027-02-01"},
        ),
        (
            ("remove-milestone", "M-3", "--expected-version", "2"),
            "remove_milestone",
            {"id": "M-3", "version": 2},
        ),
    ],
)
def test_api_writes_contract(tmp_path, monkeypatch, capsys, fake_api, command, op, params):
    from uuid import UUID

    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    before = (root / "initiatives/demo.yaml").read_bytes()
    result = run(monkeypatch, root, capsys, *command)
    path, auth, body = fake_api["requests"][-1]
    assert path == f"/api/ops/{op}" and auth == "Bearer test-token"
    assert UUID(body["op_id"]).version == 4
    if command[1] == "T-1":
        params = {**params, "id": "T-1", "version": 7}
    assert body["args"] == params
    assert "updated_by" not in result
    # マイルストーンの版は、ほかに見る所がないので出す
    assert ("version" in result) == op.endswith("_milestone")
    assert (root / "initiatives/demo.yaml").read_bytes() == before


def test_show_version_reads_initiative_from_api(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    assert run(monkeypatch, root, capsys, "show", "demo", "--version")["version"] == 5
    assert [path for path, _, _ in fake_api["requests"]] == ["/api/initiatives/demo"]


def test_edit_initiative_stops_on_worker_without_versions(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    del fake_api["initiative"]["version"]
    with pytest.raises(SystemExit, match="Worker を更新"):
        run(monkeypatch, root, capsys, "edit-initiative", "demo", "--title", "新")
    assert not [body for _, _, body in fake_api["requests"] if body]


def test_edit_initiative_in_yaml_changes_only_given_fields(tmp_path, monkeypatch, capsys):
    root = make_repo(tmp_path, [])
    before = run(monkeypatch, root, capsys, "show", "demo")
    run(monkeypatch, root, capsys, "edit-initiative", "demo", "--summary", "新しい目的")
    after = run(monkeypatch, root, capsys, "show", "demo")
    assert after == {**before, "summary": "新しい目的"}
    for command, message in (
        (("demo",), "どちらか"),
        (("demo", "--title", " "), "空"),
        (("nothing", "--title", "a"), "ありません"),
    ):
        with pytest.raises(SystemExit, match=message):
            run(monkeypatch, root, capsys, "edit-initiative", *command)
    assert run(monkeypatch, root, capsys, "show", "demo") == after


def test_api_conflict_is_not_retried(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["conflict"] = True
    with pytest.raises(SystemExit, match="409"):
        run(monkeypatch, root, capsys, "status", "T-1", "done")
    assert len([r for r in fake_api["requests"] if r[2]]) == 1


def test_api_retry_keeps_operation_id(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["disconnect"] = True
    run(monkeypatch, root, capsys, "status", "T-1", "done")
    writes = [body for _, _, body in fake_api["requests"] if body]
    assert len(writes) == 2 and writes[0] == writes[1]
    assert fake_api["applied"] == 1
    # 版を読む GET、POST、応答を失った後の再送すべてでクライアント名を名乗る。
    assert len(fake_api["requests"]) == 3
    assert fake_api["user_agents"] == [["roadmap-cli"]] * 3


@pytest.mark.parametrize("status", [400, 403, 408, 429])
@pytest.mark.parametrize("write", [False, True])
def test_api_non_json_client_error_identifies_possible_gateway(fake_api, status, write):
    from uuid import uuid4

    from roadmap.api import Client, UncertainResponse

    payload = b"error code: 1010 test-token"
    fake_api["error"] = (status, payload)
    fake_api["write_error"] = (status, payload)
    path = "/api/ops/test" if write else "/api/admin/maintenance"
    body = {"op_id": str(uuid4()), "args": {}} if write else None
    client = Client({"api_url": fake_api["url"]})
    with pytest.raises(UncertainResponse) as error:
        client.request(path, body, shape=False)
    message = str(error.value)
    assert f"HTTP {status}" in message
    assert "JSON でない応答" in message
    assert "アプリの手前の入口が返した可能性" in message
    assert "権限" not in message
    assert "error code: 1010" not in message
    assert "test-token" not in message
    assert len(fake_api["requests"]) == 1


def test_api_unreadable_client_error_does_not_claim_non_json(fake_api):
    from roadmap.api import Client, UncertainResponse

    fake_api["error"] = (403, {"error": "forbidden", "message": "test-token"})
    fake_api["truncate_error"] = True
    client = Client({"api_url": fake_api["url"]})
    with pytest.raises(UncertainResponse) as error:
        client.request("/api/admin/maintenance", shape=False)
    message = str(error.value)
    assert "HTTP 403" in message
    assert "JSON でない応答" not in message
    assert "test-token" not in message
    assert len(fake_api["requests"]) == 1


def test_api_non_json_forbidden_preserves_cli_retry_args(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["write_error"] = (403, b"error code: 1010 test-token")
    with pytest.raises(SystemExit) as error:
        run(monkeypatch, root, capsys, "status", "T-1", "done")
    message = str(error.value)
    assert "HTTP 403" in message
    assert "アプリの手前の入口が返した可能性" in message
    assert "--op-id" in message
    assert "--expected-version 7" in message
    assert "error code: 1010" not in message
    assert "test-token" not in message
    assert len([body for _, _, body in fake_api["requests"] if body]) == 1


@pytest.mark.parametrize("key", ["depends_on", "related", "dependents", "links"])
def test_api_show_tree_rejects_malformed_root_lists(tmp_path, monkeypatch, capsys, fake_api, key):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["task"]["tree"] = []
    fake_api["task"][key] = 3
    with pytest.raises(SystemExit, match=f"API の {key}"):
        run(monkeypatch, root, capsys, "show", "T-1", "--tree")


@pytest.mark.parametrize("source", ["yaml", "api"])
def test_freeze_is_checked_after_lock(tmp_path, monkeypatch, capsys, fake_api, source):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    if source == "api":
        use_api(root, fake_api)
    before = (root / "initiatives/demo.yaml").read_bytes()
    original = store.fcntl.flock

    def freeze_on_lock(fd, op):
        original(fd, op)
        if op == store.fcntl.LOCK_EX:
            (root / ".roadmap-freeze").touch()

    monkeypatch.setattr(store.fcntl, "flock", freeze_on_lock)
    with pytest.raises(SystemExit, match="roadmap-freeze"):
        run(monkeypatch, root, capsys, "status", "T-1", "done")
    assert (root / "initiatives/demo.yaml").read_bytes() == before
    assert fake_api["requests"] == []


def test_source_is_read_after_lock(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    original = store.fcntl.flock

    def switch_on_lock(fd, op):
        original(fd, op)
        if op == store.fcntl.LOCK_EX:
            use_api(root, fake_api)

    monkeypatch.setattr(store.fcntl, "flock", switch_on_lock)
    run(monkeypatch, root, capsys, "status", "T-1", "done")
    assert fake_api["requests"][-1][0] == "/api/ops/set_status"
    assert Roadmap.load(root).task_index()["T-1"][0]["status"] == "todo"


def test_direct_save_rejects_switched_source(tmp_path, fake_api):
    root = make_repo(tmp_path, [])
    rm = Roadmap.load(root)
    use_api(root, fake_api)
    with pytest.raises(SystemExit, match="API"):
        rm.save()


def test_api_write_can_be_read_back(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    written = run(monkeypatch, root, capsys, "status", "T-1", "in_progress")
    shown = run(monkeypatch, root, capsys, "show", "T-1")
    assert written["status"] == shown["status"] == "in_progress"


def test_api_ignores_local_notes(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    (root / "notes").mkdir()
    (root / "notes/T-1.md").write_text("古いメモ")
    (root / "notes/T-999.md").touch()
    use_api(root, fake_api)
    shown = run(monkeypatch, root, capsys, "show", "T-1", "--notes")
    assert "notes_file" not in shown
    assert run(monkeypatch, root, capsys, "validate")["ok"]
    built = run(monkeypatch, root, capsys, "build")
    assert "notes/T-1.md" not in Path(built["path"]).read_text()
    assert run(monkeypatch, root, capsys, "archive") == []


def test_waiting_writer_observes_freeze(tmp_path):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    with (root / ".roadmap.lock").open("a") as lock:
        store.fcntl.flock(lock, store.fcntl.LOCK_EX)
        process = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "from roadmap import cli, store\noriginal = store.fcntl.flock\ndef waiting(fd, op):\n if op == store.fcntl.LOCK_EX: print('locking', flush=True)\n return original(fd, op)\nstore.fcntl.flock = waiting\ncli.main(['status', 'T-1', 'done', '--json'])",
            ],
            env={**os.environ, "ROADMAP_ROOT": str(root)},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            assert select.select([process.stdout], [], [], 10)[0]
            assert process.stdout.readline() == "locking\n"
            with pytest.raises(subprocess.TimeoutExpired):
                process.communicate(timeout=0.3)
            (root / ".roadmap-freeze").touch()
        finally:
            store.fcntl.flock(lock, store.fcntl.LOCK_UN)
        stdout, stderr = process.communicate(timeout=10)
    assert process.returncode != 0 and "roadmap-freeze" in stderr and not stdout
    assert Roadmap.load(root).task_index()["T-1"][0]["status"] == "todo"


def test_keychain_token_reads_without_exposing_secret(monkeypatch):
    from roadmap import api

    calls = []

    def security(argv, **kwargs):
        calls.append((argv, kwargs))
        return subprocess.CompletedProcess(argv, 0, "fake-secret\n", "")

    monkeypatch.setattr(api.subprocess, "run", security)
    assert api.keychain_token("https://example.com") == "fake-secret"
    assert calls[0][0] == [
        "security",
        "find-generic-password",
        "-s",
        "roadmap",
        "-a",
        "https://example.com",
        "-w",
    ]
    assert calls[0][1]["capture_output"]
    monkeypatch.setattr(
        api.subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess([], 1, "fake-secret", "fake-secret"),
    )
    with pytest.raises(SystemExit) as error:
        api.keychain_token("https://example.com")
    assert "fake-secret" not in str(error.value)


@pytest.mark.parametrize(
    "url",
    [
        "http://example.com",
        "https://user:secret@example.com",
        "https://example.com/api",
        "https://example.com?secret=x",
        "",
        "https://[bad",
        "https://example.com:bad",
        " https://example.com",
        "https://example.com?",
        "https://example.com#",
    ],
)
def test_api_rejects_unsafe_urls(url, fake_api):
    from roadmap.api import Client

    with pytest.raises(SystemExit):
        Client({"api_url": url})


@pytest.mark.parametrize(("flag", "status"), [("redirect", 302), ("unauthorized", 401)])
def test_api_does_not_retry_or_follow_auth_errors(
    tmp_path, monkeypatch, capsys, fake_api, flag, status
):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api[flag] = True
    with pytest.raises(SystemExit, match=str(status)):
        run(monkeypatch, root, capsys, "list")
    assert len(fake_api["requests"]) == 1


def test_api_view_uses_remote_data(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    opened = []
    monkeypatch.setattr(cli.webbrowser, "open", lambda url: opened.append(url) or True)
    result = run(monkeypatch, root, capsys, "view")
    assert result["opened"] and opened == [Path(result["path"]).as_uri()]
    html = Path(result["path"]).read_text()
    assert "T-1" in html
    assert "正本は API（D1）" in html
    assert "initiatives/demo.yaml" not in html


@pytest.mark.parametrize(
    "config",
    ['source = "invalid"', "source = [", 'sorce = "api"', 'api_url = "https://example.com"'],
)
def test_invalid_configuration_does_not_write(tmp_path, monkeypatch, capsys, config):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    (root / "roadmap.toml").write_text(config)
    with pytest.raises(SystemExit):
        run(monkeypatch, root, capsys, "status", "T-1", "done")
    assert Roadmap.load(root).task_index()["T-1"][0]["status"] == "todo"


def test_api_expected_version_is_not_refreshed(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    version = run(monkeypatch, root, capsys, "show", "T-1", "--version")
    assert version["id"] == "T-1" and version["version"] == 7
    assert version["title"] == "a" and version["status"] == "todo"
    fake_api["requests"].clear()
    fake_api["task"]["version"] = 8
    with pytest.raises(SystemExit, match="409.*版違い"):
        run(monkeypatch, root, capsys, "status", "T-1", "done", "--expected-version", "7")
    assert len(fake_api["requests"]) == 1
    assert fake_api["requests"][0][2]["args"]["version"] == 7


def test_api_root_without_yaml(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    shutil.rmtree(root / "initiatives")
    use_api(root, fake_api)
    monkeypatch.delenv("ROADMAP_ROOT", raising=False)
    monkeypatch.chdir(root)
    assert store.find_root() == root
    cli.main(["list", "--json"])
    assert json.loads(capsys.readouterr().out)[0]["id"] == "T-1"


def test_api_human_add_displays_id(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    monkeypatch.setenv("ROADMAP_ROOT", str(root))
    cli.main(["add", "demo", "b"])
    assert "追加しました: T-1 b" in capsys.readouterr().out


@pytest.mark.parametrize(("status", "message"), [(400, "引数が不正です"), (503, "保守中です")])
def test_api_preserves_error_reason(tmp_path, monkeypatch, capsys, fake_api, status, message):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["error"] = (status, {"message": message + " test-token"})
    with pytest.raises(SystemExit, match=message) as error:
        run(monkeypatch, root, capsys, "list")
    assert "test-token" not in str(error.value)


def test_api_handles_malformed_success(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["malformed"] = True
    with pytest.raises(SystemExit, match="JSON 応答"):
        run(monkeypatch, root, capsys, "list")


def test_api_handles_new_initiative_during_read(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["new_initiative"] = True
    assert run(monkeypatch, root, capsys, "list")[0]["initiative"] == "demo"


def test_initiative_named_like_a_milestone_is_read_as_initiative(
    tmp_path, monkeypatch, capsys, fake_api
):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["new_initiative"] = True
    fake_api["initiative"]["id"] = fake_api["task"]["initiative"] = "milestone-tool"
    assert run(monkeypatch, root, capsys, "list")[0]["initiative"] == "milestone-tool"


def test_api_manual_retry_replays_uncertain_write(tmp_path, monkeypatch, capsys, fake_api):
    import re

    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["drop_all_writes"] = True
    with pytest.raises(SystemExit) as error:
        run(monkeypatch, root, capsys, "add", "demo", "b")
    op_id = re.search(r"--op-id ([a-f0-9-]{36})", str(error.value)).group(1)
    fake_api["drop_all_writes"] = False
    run(monkeypatch, root, capsys, "add", "demo", "b", "--op-id", op_id)
    writes = [body for _, _, body in fake_api["requests"] if body]
    assert len(writes) == 3 and writes[0] == writes[1] == writes[2]
    assert fake_api["applied"] == 1
    assert fake_api["user_agents"] == [["roadmap-cli"]] * 3


def test_api_malformed_write_reports_uncertainty_and_id(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["malformed_write"] = True
    with pytest.raises(SystemExit) as error:
        run(monkeypatch, root, capsys, "status", "T-1", "done")
    assert "成否" in str(error.value) and "--op-id" in str(error.value)
    assert "--expected-version 7" in str(error.value)


def test_missing_api_configuration_after_yaml_removal_fails(tmp_path, monkeypatch):
    root = make_repo(tmp_path, [])
    shutil.rmtree(root / "initiatives")
    monkeypatch.delenv("ROADMAP_ROOT", raising=False)
    monkeypatch.chdir(root)
    (root / "roadmap.toml").unlink()
    with pytest.raises(SystemExit, match="roadmap.toml がありません"):
        cli.main(["add", "demo", "b"])
    assert not (root / "initiatives").exists()


@pytest.mark.parametrize(
    "command",
    [["list"], ["status", "T-1", "done"], ["add-initiative", "new", "新規", "--summary", "目的"]],
)
def test_missing_configuration_never_falls_back_to_old_yaml(tmp_path, monkeypatch, command):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    (root / "roadmap.toml").unlink()
    before = (root / "initiatives/demo.yaml").read_bytes()
    monkeypatch.setenv("ROADMAP_ROOT", str(root))
    with pytest.raises(SystemExit, match='source = "api"'):
        cli.main(command)
    assert (root / "initiatives/demo.yaml").read_bytes() == before
    assert not (root / "initiatives/new.yaml").exists()


def test_removed_configuration_is_checked_after_lock(tmp_path, monkeypatch, capsys):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    original = store.fcntl.flock

    def remove_on_lock(fd, operation):
        original(fd, operation)
        if operation == store.fcntl.LOCK_EX:
            (root / "roadmap.toml").unlink()

    monkeypatch.setattr(store.fcntl, "flock", remove_on_lock)
    with pytest.raises(SystemExit, match="roadmap.toml がありません"):
        run(monkeypatch, root, capsys, "status", "T-1", "done")
    assert Roadmap.load(root).task_index()["T-1"][0]["status"] == "todo"


def test_source_command_can_create_initial_api_configuration(tmp_path, monkeypatch, capsys):
    root = make_repo(tmp_path, [])
    (root / "roadmap.toml").unlink()
    result = run(
        monkeypatch,
        root,
        capsys,
        "migrate",
        "source",
        "api",
        "--api-url",
        "https://roadmap.example.com",
    )
    assert result == {"source": "api", "api_url": "https://roadmap.example.com"}


SCHEMA = Path(__file__).resolve().parents[1] / "schema" / "roadmap.schema.json"


@pytest.mark.parametrize(
    "environment",
    ["自宅の開発環境", "共有 runner", "Mac Studio", "Raspberry Pi", "GitHub Actions", "🌱" * 64],
)
def test_environment_accepts_free_text_and_existing_values(
    tmp_path, monkeypatch, capsys, environment
):
    root = make_repo(tmp_path, [])
    task = run(monkeypatch, root, capsys, "add", "demo", "作業", "--environment", environment)
    assert run(monkeypatch, root, capsys, "show", task["id"])["environment"] == environment
    initiative = run(
        monkeypatch,
        root,
        capsys,
        "add-initiative",
        "custom",
        "サンプル",
        "--summary",
        "目的",
        "--environment",
        environment,
    )
    assert initiative["environment"] == environment


@pytest.mark.parametrize(
    "environment",
    [
        "",
        "x" * 65,
        "🌱" * 65,
        " ",
        "\u3000",
        "\ufeff",
        "line\nbreak",
        "ending\n",
        "tab\tname",
        "bad\x00name",
        "bad\x7fname",
        "bad\x9fname",
    ],
)
def test_environment_rejects_invalid_cli_and_yaml_values(
    tmp_path, monkeypatch, capsys, environment
):
    root = make_repo(tmp_path, [])
    monkeypatch.setenv("ROADMAP_ROOT", str(root))
    with pytest.raises(SystemExit):
        cli.main(["add", "demo", "作業", "--environment", environment])
    assert not Roadmap.load(root).task_index()
    document = root / "initiatives/demo.yaml"
    data = yaml.safe_load(document.read_text())
    data["environment"] = environment
    document.write_text(yaml.safe_dump(data, allow_unicode=True))
    assert validate(Roadmap.load(root))


def make_repo(tmp_path: Path, tasks: list[dict], archived: list[dict] | None = None) -> Path:
    (tmp_path / "roadmap.toml").write_text('source = "yaml"\n')
    (tmp_path / "schema").mkdir()
    shutil.copy(SCHEMA, tmp_path / "schema")
    (tmp_path / "initiatives").mkdir()
    (tmp_path / "archive").mkdir()
    data = {"id": "demo", "title": "Demo", "summary": "目的", "status": "active", "tasks": tasks}
    (tmp_path / "initiatives" / "demo.yaml").write_text(yaml.safe_dump(data, allow_unicode=True))
    if archived:
        arch = {"initiative": "demo", "tasks": archived}
        (tmp_path / "archive" / "demo.yaml").write_text(yaml.safe_dump(arch, allow_unicode=True))
    return tmp_path


def run(monkeypatch, root: Path, capsys, *argv: str):
    monkeypatch.setenv("ROADMAP_ROOT", str(root))
    cli.main([*argv, "--json"])
    return json.loads(capsys.readouterr().out)


def test_find_cycle():
    assert find_cycle({"a": ["b"], "b": ["c"], "c": []}) is None
    assert find_cycle({"a": ["b"], "b": ["a"]}) == ["a", "b", "a"]


def test_validate_reports_cycle_and_missing(tmp_path):
    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "a", "status": "todo", "depends_on": ["T-2"]},
            {"id": "T-2", "title": "b", "status": "todo", "depends_on": ["T-1", "T-9"]},
        ],
    )
    errors = validate(Roadmap.load(root))
    assert any("循環" in e for e in errors)
    assert any("T-9 が存在しません" in e for e in errors)


def test_validate_rejects_schema_errors(tmp_path):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "doing"}])
    assert any("doing" in e for e in validate(Roadmap.load(root)))


def test_validate_rejects_duplicate_ids(tmp_path):
    root = make_repo(
        tmp_path,
        [{"id": "T-1", "title": "a", "status": "todo"}],
        archived=[{"id": "T-1", "title": "a", "status": "done"}],
    )
    assert any("重複" in e for e in validate(Roadmap.load(root)))


def test_next_needs_all_deps_done(tmp_path, monkeypatch, capsys):
    root = make_repo(
        tmp_path,
        [
            {"id": "T-2", "title": "ready", "status": "todo", "depends_on": ["T-1"]},
            {"id": "T-3", "title": "waiting", "status": "todo", "depends_on": ["T-2"]},
            {"id": "T-4", "title": "blocked", "status": "todo", "blocked_reason": "人待ち"},
        ],
        archived=[{"id": "T-1", "title": "done", "status": "done"}],
    )
    assert [t["id"] for t in run(monkeypatch, root, capsys, "next")] == ["T-2"]


def test_write_commands_validate_before_saving(tmp_path, monkeypatch, capsys):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    added = run(monkeypatch, root, capsys, "add", "demo", "b", "--depends-on", "T-1")
    assert added["id"] == "T-2"
    run(monkeypatch, root, capsys, "status", "T-1", "done")
    run(monkeypatch, root, capsys, "link", "T-2", "https://github.com/x/y/pull/1")
    with pytest.raises(SystemExit):
        run(monkeypatch, root, capsys, "depend", "T-1", "T-2")  # 循環になるので書かない
    data = yaml.safe_load((root / "initiatives" / "demo.yaml").read_text())
    t1, t2 = data["tasks"]
    assert t1["status"] == "done" and "depends_on" not in t1
    assert t2["links"] == ["https://github.com/x/y/pull/1"]
    moved = run(monkeypatch, root, capsys, "archive")
    assert moved == ["T-1"]
    assert run(monkeypatch, root, capsys, "validate")["ok"]


def test_build_writes_html(tmp_path, monkeypatch, capsys):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "<b>", "status": "in_progress"}])
    out = run(monkeypatch, root, capsys, "build")
    html = Path(out["path"]).read_text()
    assert "&lt;b&gt;" in html and "<script src" not in html and "<link" not in html
    assert "YAML（サンプル・移行用）" in html
    assert "initiatives/demo.yaml" in html


def test_view_builds_and_opens(tmp_path, monkeypatch, capsys):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    opened = []
    monkeypatch.setattr(cli.webbrowser, "open", lambda url: opened.append(url) or True)
    out = run(monkeypatch, root, capsys, "view")
    assert out["opened"] and opened == [Path(out["path"]).as_uri()]


def test_failed_archive_write_keeps_tasks(tmp_path, monkeypatch, capsys):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "done"}])
    before = (root / "initiatives" / "demo.yaml").read_text()
    real_dump = store.dump_doc

    def failing_dump(doc):
        if doc.kind == "archive":
            raise OSError("disk full")
        return real_dump(doc)

    monkeypatch.setattr(store, "dump_doc", failing_dump)
    with pytest.raises(OSError):
        run(monkeypatch, root, capsys, "archive")
    assert (root / "initiatives" / "demo.yaml").read_text() == before
    assert not list(root.rglob("*.tmp"))
    monkeypatch.setattr(store, "dump_doc", real_dump)
    assert [t["id"] for t in run(monkeypatch, root, capsys, "list", "--all")] == ["T-1"]


def test_duplicate_yaml_keys_are_rejected(tmp_path):
    root = make_repo(tmp_path, [])
    path = root / "initiatives" / "demo.yaml"
    path.write_text(path.read_text() + "title: again\n")
    errors = validate(Roadmap.load(root))
    assert any("重複" in e for e in errors)


@pytest.mark.parametrize(
    "text",
    [
        "- just\n- a list\n",
        "id: demo\ntitle: D\nsummary: s\nstatus: active\ntasks: nope\n",
        "id: demo\ntitle: D\nsummary: s\nstatus: active\ntasks:\n- plain string\n- {title: no id}\n",
        "id: demo\ntitle: [unclosed\n",
    ],
)
def test_broken_structure_is_a_validation_error(tmp_path, monkeypatch, capsys, text):
    root = make_repo(tmp_path, [])
    (root / "initiatives" / "demo.yaml").write_text(text)
    assert validate(Roadmap.load(root))
    monkeypatch.setenv("ROADMAP_ROOT", str(root))
    with pytest.raises(SystemExit) as e:
        cli.main(["validate", "--json"])
    assert e.value.code == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False
    with pytest.raises(SystemExit) as e:
        cli.main(["list"])
    assert "検証エラー" in str(e.value.code)


def test_reopening_archived_task_moves_it_back(tmp_path, monkeypatch, capsys):
    root = make_repo(
        tmp_path,
        [{"id": "T-2", "title": "b", "status": "todo"}],
        archived=[{"id": "T-1", "title": "a", "status": "done"}],
    )
    run(monkeypatch, root, capsys, "status", "T-1", "todo")
    home = yaml.safe_load((root / "initiatives" / "demo.yaml").read_text())
    arch = yaml.safe_load((root / "archive" / "demo.yaml").read_text())
    assert [t["id"] for t in home["tasks"]] == ["T-2", "T-1"]
    assert arch["tasks"] == []
    assert run(monkeypatch, root, capsys, "validate")["ok"]


@pytest.mark.parametrize(
    ("argv", "tasks", "archived"),
    [
        (["archive"], [{"id": "T-1", "title": "a", "status": "done"}], None),
        (
            ["status", "T-1", "todo"],
            [{"id": "T-2", "title": "b", "status": "todo"}],
            [{"id": "T-1", "title": "a", "status": "done"}],
        ),
    ],
)
def test_interrupted_move_keeps_at_least_one_copy(
    tmp_path, monkeypatch, capsys, argv, tasks, archived
):
    """移す先を先に置き換えるので、2 つ目の置き換えで止まってもタスクは残る。"""
    root = make_repo(tmp_path, tasks, archived)
    real_replace = store.os.replace
    calls = []

    def flaky_replace(src, dst):
        calls.append(dst)
        if len(calls) == 2:
            raise OSError("interrupted")
        return real_replace(src, dst)

    monkeypatch.setattr(store.os, "replace", flaky_replace)
    with pytest.raises(OSError):
        run(monkeypatch, root, capsys, *argv)
    monkeypatch.setattr(store.os, "replace", real_replace)
    ids = []
    for folder in ("initiatives", "archive"):
        for p in (root / folder).glob("*.yaml"):
            ids += [t["id"] for t in yaml.safe_load(p.read_text())["tasks"]]
    assert "T-1" in ids


def test_validate_json_on_wrong_relation_types(tmp_path, monkeypatch, capsys):
    root = make_repo(tmp_path, [])
    (root / "initiatives" / "demo.yaml").write_text(
        "id: demo\ntitle: D\nsummary: s\nstatus: active\ntasks:\n"
        "- {id: T-1, title: a, status: todo, depends_on: 1, related: x, parent: 3}\n"
    )
    monkeypatch.setenv("ROADMAP_ROOT", str(root))
    with pytest.raises(SystemExit) as e:
        cli.main(["validate", "--json"])
    assert e.value.code == 1
    result = json.loads(capsys.readouterr().out)
    assert result["ok"] is False and any("depends_on" in err for err in result["errors"])


def test_schedule_packs_forward_from_today(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(
        tmp_path,
        [
            {"id": "T-2", "title": "b", "status": "in_progress", "depends_on": ["T-1"]},
            {"id": "T-3", "title": "c", "status": "todo", "depends_on": ["T-2"], "estimate": 3},
            {
                "id": "T-4",
                "title": "d",
                "status": "todo",
                "start": "2026-12-20",
                "due": "2026-12-22",
            },
            {
                "id": "T-5",
                "title": "e",
                "status": "todo",
                "depends_on": ["T-3"],
                "due": "2026-12-14",
            },
        ],
        archived=[{"id": "T-1", "title": "a", "status": "done", "completed": "2026-12-10"}],
    )
    rows = {r["id"]: r for r in run(monkeypatch, root, capsys, "gantt", "--all")}
    assert (rows["T-1"]["start"], rows["T-1"]["end"]) == ("2026-12-10", "2026-12-10")
    assert (rows["T-2"]["start"], rows["T-2"]["end"]) == ("2026-12-12", "2026-12-12")
    assert (rows["T-3"]["start"], rows["T-3"]["end"]) == ("2026-12-13", "2026-12-15")
    assert rows["T-3"]["start_auto"] and rows["T-3"]["end_auto"]
    assert (rows["T-4"]["start"], rows["T-4"]["end"]) == ("2026-12-20", "2026-12-22")
    assert not rows["T-4"]["start_auto"] and not rows["T-4"]["end_auto"]
    assert rows["T-5"]["start"] == "2026-12-16" and rows["T-5"]["overdue"]


def test_phase_and_schedule_commands(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo"}])
    run(monkeypatch, root, capsys, "phase", "T-1", "設計")
    run(monkeypatch, root, capsys, "schedule", "T-1", "--start", "2026-12-20", "--estimate", "2")
    t = run(monkeypatch, root, capsys, "status", "T-1", "done")
    assert t["phase"] == "設計" and t["start"] == "2026-12-20" and t["estimate"] == 2
    assert t["completed"] == "2026-12-12"
    t = run(monkeypatch, root, capsys, "status", "T-1", "todo")
    assert "completed" not in t
    run(monkeypatch, root, capsys, "schedule", "T-1", "--clear", "start")
    t = run(monkeypatch, root, capsys, "phase", "T-1")
    assert "phase" not in t and "start" not in t
    with pytest.raises(SystemExit):
        cli.main(["phase", "T-1", "設計中"])


def test_build_has_gantt_phases_and_zoom(tmp_path, monkeypatch, capsys):
    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "a", "status": "done", "phase": "設計"},
            {
                "id": "T-2",
                "title": "b",
                "status": "in_progress",
                "phase": "実装",
                "depends_on": ["T-1"],
            },
            {"id": "T-3", "title": "c", "status": "todo", "phase": "実装", "due": "2030-01-01"},
        ],
    )
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    assert 'class="gantt"' in html and 'id="gantt-filter"' in html
    assert "設計 1/1" in html and "実装 0/2 <b>いま</b>" in html
    assert 'class="due' in html and "roadmap-zoom" in html


@pytest.mark.parametrize("field", ["start", "due", "completed"])
def test_impossible_dates_are_rejected(tmp_path, field):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo", field: "2026-02-30"}])
    assert any("2026-02-30" in e for e in validate(Roadmap.load(root)))


def test_start_after_due_is_rejected(tmp_path, monkeypatch, capsys):
    root = make_repo(
        tmp_path,
        [{"id": "T-1", "title": "a", "status": "todo", "start": "2026-12-20", "due": "2026-12-10"}],
    )
    assert any("より後" in e for e in validate(Roadmap.load(root)))
    (tmp_path / "b").mkdir()
    root2 = make_repo(tmp_path / "b", [{"id": "T-1", "title": "a", "status": "todo"}])
    with pytest.raises(SystemExit):
        run(
            monkeypatch,
            root2,
            capsys,
            "schedule",
            "T-1",
            "--start",
            "2026-12-20",
            "--due",
            "2026-12-10",
        )


def test_estimate_zero_is_not_silently_dropped(tmp_path, monkeypatch, capsys):
    root = make_repo(tmp_path, [])
    with pytest.raises(SystemExit):
        run(monkeypatch, root, capsys, "add", "demo", "x", "--estimate", "0")


def test_finished_before_planned_start_keeps_completion_date(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(
        tmp_path,
        [
            {
                "id": "T-1",
                "title": "a",
                "status": "done",
                "start": "2026-12-20",
                "completed": "2026-12-11",
            }
        ],
    )
    row = run(monkeypatch, root, capsys, "gantt", "--all")[0]
    assert (row["start"], row["end"]) == ("2026-12-11", "2026-12-11")


def test_due_marker_stays_inside_the_axis(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "far", "status": "todo", "due": "2027-03-01"},
            {"id": "T-2", "title": "past", "status": "todo", "due": "2026-10-01"},
        ],
    )
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    import re

    svg = html[html.index('<svg class="gantt"') :]
    width = float(re.search(r'width="([\d.]+)"', svg).group(1))
    xs = [float(m) for m in re.findall(r'class="due[^"]*" d="M([\d.]+),', svg)]
    # 軸の中の期限（2027-03-01）は印で、軸より前の期限（2026-10-01）は左端に日付で出す。
    assert len(xs) == 2  # 「すべて」と取り組み別の 2 枚に 1 つずつ
    assert all(0 < x < width for x in xs)
    assert "← 期限 2026-10-01" in svg


@pytest.mark.parametrize("value", ["9999-12-30", "1999-12-31"])
def test_dates_outside_practical_range_are_rejected(tmp_path, monkeypatch, capsys, value):
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo", "due": value}])
    assert any("2000-01-01〜2099-12-31" in e for e in validate(Roadmap.load(root)))
    root2 = tmp_path / "b"
    root2.mkdir()
    make_repo(root2, [{"id": "T-1", "title": "a", "status": "todo"}])
    with pytest.raises(SystemExit):
        run(monkeypatch, root2, capsys, "schedule", "T-1", "--due", value)


def test_far_due_is_shown_at_the_edge(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(tmp_path, [{"id": "T-1", "title": "a", "status": "todo", "due": "2099-12-31"}])
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    assert "期限 2099-12-31 →" in html


def test_moved_start_is_marked_auto(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(
        tmp_path,
        [
            {
                "id": "T-1",
                "title": "a",
                "status": "done",
                "start": "2026-12-20",
                "completed": "2026-12-12",
            }
        ],
    )
    row = run(monkeypatch, root, capsys, "gantt", "--all")[0]
    assert row["start"] == "2026-12-12" and row["start_auto"] is True


def _gantt_svgs(html: str) -> list[str]:
    import re

    return re.findall(r'<svg class="gantt".*?</svg>', html, re.S)


def _xs_inside(svg: str) -> bool:
    import re

    width = float(re.search(r'width="([\d.]+)"', svg).group(1))
    xs = []
    for d in re.findall(r'class="(?:dep|bar)[^"]*" d="([^"]+)"', svg):
        xs += [float(v) for v in re.findall(r"[MLH](-?[\d.]+)", d)]
    for v in re.findall(r'<(?:rect|text) class="(?:bar|due-out)[^"]*" x="(-?[\d.]+)"', svg):
        xs.append(float(v))
    return bool(xs) and all(0 <= v <= width for v in xs)


@pytest.mark.parametrize(
    "first_start",
    ["2026-12-14", "2028-01-03"],  # 軸の中 → 軸の外、軸の外 → 軸の外
)
def test_dependencies_beyond_the_axis_stay_visible(tmp_path, monkeypatch, capsys, first_start):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "a", "status": "todo", "start": first_start},
            {
                "id": "T-2",
                "title": "b",
                "status": "todo",
                "start": "2030-03-01",
                "estimate": 3,
                "depends_on": ["T-1"],
            },
        ],
    )
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    for svg in _gantt_svgs(html):
        assert _xs_inside(svg)
        # 軸の外の予定は実際の期間を端に出し、そこへの依存は点線で示す
        assert "2030-03-01〜2030-03-03 →" in svg
        assert 'class="dep wait far"' in svg
        assert "bar s-" in svg and " edge" in svg


def test_parent_cycles_and_missing_parents_are_rejected(tmp_path, monkeypatch, capsys):
    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "a", "status": "todo", "parent": "T-2"},
            {"id": "T-2", "title": "b", "status": "todo", "parent": "T-1"},
            {"id": "T-3", "title": "c", "status": "todo", "parent": "T-9"},
        ],
    )
    errors = validate(Roadmap.load(root))
    assert any("parent が循環" in e for e in errors)
    assert any("T-9" in e for e in errors)


def test_parent_command_refuses_cycles_and_deps_across_the_tree(tmp_path, monkeypatch, capsys):
    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "a", "status": "todo"},
            {"id": "T-2", "title": "b", "status": "todo"},
            {"id": "T-3", "title": "c", "status": "todo"},
        ],
    )
    run(monkeypatch, root, capsys, "parent", "T-2", "T-1")
    run(monkeypatch, root, capsys, "parent", "T-3", "T-2")  # 何段でも持てる
    with pytest.raises(SystemExit):
        run(monkeypatch, root, capsys, "parent", "T-1", "T-3")
    with pytest.raises(SystemExit):
        run(monkeypatch, root, capsys, "depend", "T-3", "T-1")  # 祖先への依存
    assert run(monkeypatch, root, capsys, "show", "T-3")["parent"] == "T-2"
    assert "parent" not in run(monkeypatch, root, capsys, "parent", "T-3")


def _tree_repo(tmp_path):
    return make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "親", "status": "in_progress"},
            {"id": "T-2", "title": "子", "status": "todo", "parent": "T-1", "estimate": 2},
            {
                "id": "T-3",
                "title": "孫",
                "status": "todo",
                "parent": "T-2",
                "start": "2026-12-20",
                "links": ["https://github.com/o/r/issues/3"],
            },
            {"id": "T-4", "title": "済んだ子", "status": "done", "parent": "T-1"},
            {"id": "T-5", "title": "別", "status": "todo", "links": ["https://example.com/5"]},
        ],
    )


def test_show_tree_includes_closed_and_cross_initiative_descendants(tmp_path, monkeypatch, capsys):
    root = _tree_repo(tmp_path)
    run(monkeypatch, root, capsys, "add-initiative", "other", "別の取り組み", "--summary", "目的")
    child = run(monkeypatch, root, capsys, "add", "other", "別の子", "--parent", "T-2")
    shown = run(monkeypatch, root, capsys, "show", "T-1", "--tree")
    assert shown["children"] == ["T-2", "T-4"]
    assert [t["id"] for t in shown["tree"]] == ["T-2", "T-3", child["id"], "T-4"]
    assert shown["tree"][2]["initiative"] == "other"
    assert shown["tree"][-1]["status"] == "done"
    run(monkeypatch, root, capsys, "archive")
    assert run(monkeypatch, root, capsys, "show", "T-1", "--tree")["tree"] == shown["tree"]


def test_api_show_tree_uses_one_versioned_response(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["task"]["tree"] = [
        {
            "id": "T-2",
            "parent": "T-1",
            "version": 4,
            "initiative": "demo",
            "title": "子",
            "status": "todo",
        }
    ]
    shown = run(monkeypatch, root, capsys, "show", "T-1", "--tree", "--version")
    assert shown["tree"] == fake_api["task"]["tree"]
    assert shown["version"] == 7
    assert [r[0] for r in fake_api["requests"]] == ["/api/tasks/T-1?tree=1"]


def test_api_show_tree_has_human_output(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["task"]["tree"] = [
        {"id": "T-2", "parent": "T-1", "initiative": "demo", "title": "子", "status": "done"},
        {"id": "T-3", "parent": "T-2", "initiative": "other", "title": "孫", "status": "todo"},
    ]
    monkeypatch.setenv("ROADMAP_ROOT", str(root))
    cli.main(["show", "T-1", "--tree"])
    output = capsys.readouterr().out
    assert "子孫:\n  T-2  子 (demo)  done\n    T-3  孫 (other)  todo" in output
    assert [r[0] for r in fake_api["requests"]] == ["/api/tasks/T-1?tree=1"]


@pytest.mark.parametrize(
    "tree",
    [
        None,
        [None],
        [{"id": "T-2"}],
        [{"id": "T-2", "parent": "T-9", "title": "子", "initiative": "demo", "status": "todo"}],
    ],
)
def test_api_show_tree_rejects_malformed_descendants(tmp_path, monkeypatch, capsys, fake_api, tree):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["task"]["tree"] = tree
    with pytest.raises(SystemExit, match="API の子孫"):
        run(monkeypatch, root, capsys, "show", "T-1", "--tree")


@pytest.mark.parametrize("source", ["yaml", "api"])
def test_show_tree_requires_a_task_id(tmp_path, monkeypatch, capsys, source):
    root = make_repo(tmp_path, [])
    if source == "api":
        (root / "roadmap.toml").write_text('source = "api"\napi_url = "https://example.com"\n')
    with pytest.raises(SystemExit, match="--tree はタスクの id"):
        run(monkeypatch, root, capsys, "show", "demo", "--tree")


def test_parent_span_summarizes_children(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = _tree_repo(tmp_path)
    rows = {r["id"]: r for r in run(monkeypatch, root, capsys, "gantt", "--all")}
    # T-2 の期間は子の T-3（12-20 の 1 日）、T-1 は子の T-2 と T-4 をまとめた期間
    assert rows["T-2"]["summary"] and rows["T-2"]["start"] == rows["T-2"]["end"] == "2026-12-20"
    assert rows["T-1"]["summary"] and rows["T-1"]["end"] == "2026-12-20"
    assert rows["T-1"]["start"] == rows["T-4"]["start"]
    assert rows["T-3"]["parent"] == "T-2"


def test_gantt_rows_nest_children_and_link_out(tmp_path, monkeypatch, capsys):
    import re

    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = _tree_repo(tmp_path)
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    svg = _gantt_svgs(html)[0]
    order = re.findall(r'<g class="row[^"]*" data-id="(T-\d+)"', svg)
    assert order.index("T-1") < order.index("T-2") < order.index("T-3")
    assert re.search(r'data-id="T-3" data-y="[\d.]+" data-anc="T-2 T-1"', svg)
    assert 'class="row parent" data-id="T-1"' in svg and 'class="tog"' in svg
    assert "summary" in svg
    # 外部リンクがある通常バーも詳細へ。↗ だけが外部 URL を開く。
    row3 = re.search(r'data-id="T-3".*?</g>', svg, re.S).group(0)
    assert row3.count('href="#task=T-3"') == 2
    assert row3.count('href="https://github.com/o/r/issues/3"') == 1
    assert re.search(r'href="#task=T-3" aria-label="T-3 の詳細を開く"><rect class="bar', row3)
    assert 'href="https://github.com/o/r/issues/3" target="_blank"' in svg
    assert 'role="group" aria-label="ガントチャート"' in svg
    # リンクのないタスクは、バーも詳細へ
    row = re.search(r'data-id="T-2".*?</g>', svg, re.S).group(0)
    assert 'target="_blank"' not in row and row.count('href="#task=T-2"') == 2
    assert re.search(
        r'href="#task=T-2" aria-label="T-2 の詳細を開く"><path class="bar.*summary', row
    )


@pytest.mark.parametrize("start", [None, "2026-12-11", "2026-12-20"])
def test_gantt_arrow_enters_successor_from_left(tmp_path, monkeypatch, capsys, start):
    import re

    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "先行", "status": "todo", "estimate": 2},
            {
                "id": "T-2",
                "title": "後続",
                "status": "todo",
                "depends_on": ["T-1"],
                **({"start": start} if start else {}),
            },
        ],
    )
    svg = _gantt_svgs(Path(run(monkeypatch, root, capsys, "build")["path"]).read_text())[0]
    path = re.search(r'class="dep[^"]*" d="([^"]+)" data-f="T-1" data-t="T-2"', svg).group(1)
    horizontal = [float(x) for x in re.findall(r"H([\d.-]+)", path)]
    assert horizontal[-1] > horizontal[-2]
    bar = re.search(r'data-id="T-2".*?<rect class="bar[^"]*" x="([\d.]+)"', svg, re.S)
    assert horizontal[-1] == float(bar.group(1)) - 2


@pytest.mark.parametrize("start", [None, "2030-01-01"])
@pytest.mark.parametrize("due", [None, "2026-12-13"])
def test_gantt_arrow_at_left_edge_stays_out_of_labels(tmp_path, monkeypatch, capsys, start, due):
    import re

    from roadmap.gantt import LABEL_W

    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "先行", "status": "todo", **({"start": start} if start else {})},
            {
                "id": "T-2",
                "title": "後続",
                "status": "todo",
                "depends_on": ["T-1"],
                "start": "2026-01-01",
                **({"due": due} if due else {}),
            },
        ],
    )
    svg = _gantt_svgs(Path(run(monkeypatch, root, capsys, "build")["path"]).read_text())[0]
    path = re.search(r'class="dep[^"]*" d="([^"]+)" data-f="T-1" data-t="T-2"', svg).group(1)
    assert all(float(x) >= LABEL_W for x in re.findall(r"[MH]([\d.-]+)", path))
    assert re.search(rf"H{LABEL_W + 6} V[\d.]+$", path)


def test_cards_nest_children_and_count_leaves(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = _tree_repo(tmp_path)
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    cards = html[html.index('<div class="cards">') : html.index('id="deps"')]
    # 進み具合は末端（T-3・T-4・T-5）で数える
    assert "1/3 完了" in cards
    # T-1 の下に T-2、その下に T-3 が入れ子で出る
    t1 = cards.index('href="#task=T-1"')
    assert t1 < cards.index('href="#task=T-2"') < cards.index('href="#task=T-3"')
    assert "子 1/2 完了" in cards and "子 0/1 完了" in cards
    assert cards.count('href="#task=T-2"') == 1  # 子はトップに重ねて出さない


def test_task_detail_data_is_embedded_safely(tmp_path, monkeypatch, capsys):
    import json as _json
    import re

    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "</script><b>x", "status": "todo"},
            {"id": "T-2", "title": "b", "status": "todo", "parent": "T-1", "depends_on": []},
        ],
    )
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    assert "</script><b>" not in html
    raw = re.search(r'<script type="application/json" id="task-data">(.*?)</script>', html, re.S)
    data = _json.loads(raw.group(1))
    assert data["T-1"]["title"] == "</script><b>x"
    assert data["T-1"]["children"] == ["T-2"] and data["T-2"]["parent"] == "T-1"


def test_children_wait_for_their_ancestors_dependencies(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(
        tmp_path,
        [
            {"id": "T-9", "title": "先", "status": "todo", "estimate": 3},
            {"id": "T-1", "title": "親", "status": "todo", "depends_on": ["T-9"]},
            {"id": "T-2", "title": "子", "status": "todo", "parent": "T-1"},
            {"id": "T-3", "title": "孫", "status": "todo", "parent": "T-2"},
        ],
    )
    # 次にできるのは T-9 だけ。孫も祖先の依存を待つ
    assert [t["id"] for t in run(monkeypatch, root, capsys, "next")] == ["T-9"]
    shown = run(monkeypatch, root, capsys, "show", "T-3")
    assert shown["unmet_depends_on"] == ["T-9"] and shown["ready"] is False
    rows = {r["id"]: r for r in run(monkeypatch, root, capsys, "gantt")}
    assert rows["T-3"]["start"] == "2026-12-15"  # T-9 が 12-12〜12-14
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    assert '"inherited": ["T-9"]' in html


def test_initiative_progress_counts_leaves_in_cli_and_cards(tmp_path, monkeypatch, capsys):
    root = _tree_repo(tmp_path)
    row = run(monkeypatch, root, capsys, "initiatives")[0]
    assert (row["done"], row["total"]) == (1, 3)
    assert sum(row["counts"].values()) == 5  # 内訳は全タスク
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    assert "1/3 完了" in html


def test_folded_rows_carry_their_arrow_ends(tmp_path, monkeypatch, capsys):
    import re

    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    root = make_repo(
        tmp_path,
        [
            {"id": "T-1", "title": "親", "status": "todo"},
            {"id": "T-2", "title": "短い子", "status": "todo", "parent": "T-1"},
            {"id": "T-3", "title": "長い子", "status": "todo", "parent": "T-1", "estimate": 9},
            {"id": "T-4", "title": "後", "status": "todo", "depends_on": ["T-2"]},
        ],
    )
    svg = _gantt_svgs(Path(run(monkeypatch, root, capsys, "build")["path"]).read_text())[0]

    def attrs(tid):
        g = re.search(rf'<g class="row[^"]*" data-id="{tid}"[^>]*>', svg).group(0)
        return {k: float(v) for k, v in re.findall(r'data-(sx|dx)="([\d.]+)"', g)}

    # 親の出発点は、親のまとめのバーの右端（長い子の終わり）。たたむと矢印はここから出る
    bar = re.search(
        r'data-id="T-1".*?class="bar[^"]*summary" d="M([\d.]+),[\d.]+ H([\d.]+)', svg, re.S
    )
    assert attrs("T-1")["sx"] == pytest.approx(float(bar.group(2)) + 1)
    assert attrs("T-2")["sx"] < attrs("T-1")["sx"]
    assert 'data-f="T-2" data-t="T-4"' in svg


def test_deep_parent_chains_do_not_hit_the_recursion_limit(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    n = 1100  # 再帰の上限（1000）を超える深さ
    tasks = [{"id": "T-1", "title": "t1", "status": "todo"}]
    tasks += [
        {"id": f"T-{i}", "title": f"t{i}", "status": "todo", "parent": f"T-{i - 1}"}
        for i in range(2, n + 1)
    ]
    tasks.append({"id": f"T-{n + 1}", "title": "鎖", "status": "todo", "depends_on": [f"T-{n}"]})
    root = make_repo(tmp_path, tasks)
    assert validate(Roadmap.load(root)) == []
    assert len(run(monkeypatch, root, capsys, "gantt")) == n + 1
    html = Path(run(monkeypatch, root, capsys, "build")["path"]).read_text()
    assert f'data-id="T-{n}"' in html


def test_deep_rows_stay_inside_the_label_column(tmp_path, monkeypatch, capsys):
    import re

    from roadmap import gantt

    monkeypatch.setenv("ROADMAP_TODAY", "2026-12-12")
    n = 40
    tasks = [{"id": "T-1", "title": "t1", "status": "todo"}]
    tasks += [
        {"id": f"T-{i}", "title": f"t{i}", "status": "todo", "parent": f"T-{i - 1}"}
        for i in range(2, n + 1)
    ]
    html = Path(run(monkeypatch, make_repo(tmp_path, tasks), capsys, "build")["path"]).read_text()
    svg = _gantt_svgs(html)[0]
    limit = gantt.LABEL_W - gantt.PHASE_W
    xs = [float(x) for x in re.findall(r'<text class="(?:lbl[^"]*|tog)" x="([\d.]+)"', svg)]
    assert len(xs) == n + (n - 1)  # 題名は全行、たたむ印は子を持つ行
    assert max(xs) < limit
    # 深い行にも、詳細へのリンクとたたむ印がある
    for i in (n - 1, n):
        row = re.search(rf'data-id="T-{i}".*?</g>', svg, re.S).group(0)
        assert f'href="#task=T-{i}"' in row
    assert 'class="tog"' in re.search(rf'data-id="T-{n - 1}".*?</g>', svg, re.S).group(0)
    # カードの入れ子も、深い段は字下げを増やさない
    assert 'class="kids deep"' in html


def test_api_show_notes_reads_long_body(tmp_path, monkeypatch, capsys, fake_api):
    root = make_repo(tmp_path, [])
    use_api(root, fake_api)
    fake_api["task"]["notes_body"] = "# 経緯\n長い本文"
    assert "notes_body" not in run(monkeypatch, root, capsys, "show", "T-1")
    shown = run(monkeypatch, root, capsys, "show", "T-1", "--notes")
    assert shown["notes_body"] == "# 経緯\n長い本文"


def test_admin_maintenance_uses_api_url_while_source_is_yaml(
    tmp_path, monkeypatch, capsys, fake_api
):
    root = make_repo(tmp_path, [])
    # 移行の途中は向き先を YAML のまま、保守のモードだけ API へ送る。
    (root / "roadmap.toml").write_text(f'source = "yaml"\napi_url = "{fake_api["url"]}"\n')
    status = run(monkeypatch, root, capsys, "admin", "maintenance", "status")
    assert status["mode"] == "open"
    work = "0b3f8d0e-9a59-4c6c-9a10-8d2f0d1f6b11"
    closed = run(monkeypatch, root, capsys, "admin", "maintenance", "close", "--work-id", work)
    assert closed == {"mode": "closed", "owner": work, "queued": 0}
    path, auth, body = fake_api["requests"][-1]
    assert (path, auth, body) == (
        "/api/admin/maintenance/close",
        "Bearer test-token",
        {"work_id": work},
    )
    with pytest.raises(SystemExit):
        run(monkeypatch, root, capsys, "admin", "maintenance", "open")


def git_repo(tmp_path: Path, tasks: list[dict]) -> Path:
    root = make_repo(tmp_path, tasks)
    for command in (
        ["git", "init", "-q"],
        ["git", "add", "schema", "initiatives"],
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"],
    ):
        subprocess.run(command, cwd=root, check=True)
    return root


def test_migrate_snapshot_verify_freeze_and_source(tmp_path_factory, monkeypatch, capsys):
    # コミットのフックの中では GIT_DIR などがこのリポジトリを指している。消さないと、下の git が
    # 一時のリポジトリではなくこのリポジトリを書き換える。
    for key in [k for k in os.environ if k.startswith("GIT_")]:
        monkeypatch.delenv(key)
    root = git_repo(
        tmp_path_factory.mktemp("repo"), [{"id": "T-1", "title": "a", "status": "todo"}]
    )
    out = tmp_path_factory.mktemp("work") / "snap"
    state = run(monkeypatch, root, capsys, "migrate", "snapshot", str(out))
    assert (out / "initiatives/demo.yaml").exists()
    assert run(monkeypatch, root, capsys, "migrate", "verify-snapshot", str(out)) == state
    assert run(monkeypatch, root, capsys, "migrate", "compare", str(out), str(out))["same"]

    # 固定の後の書き込みは、停止の印で断る
    run(monkeypatch, root, capsys, "migrate", "freeze")
    with pytest.raises(SystemExit, match="roadmap-freeze"):
        run(monkeypatch, root, capsys, "status", "T-1", "done")
    run(monkeypatch, root, capsys, "migrate", "unfreeze")

    # 固定した後に変わったら、確定の前の確かめで止まる
    run(monkeypatch, root, capsys, "status", "T-1", "done")
    with pytest.raises(SystemExit, match="未コミット"):
        run(monkeypatch, root, capsys, "migrate", "verify-snapshot", str(out))

    # リポジトリの中へは固定しない
    with pytest.raises(SystemExit, match="リポジトリの外"):
        run(monkeypatch, root, capsys, "migrate", "snapshot", str(root / "snap"))

    config = run(
        monkeypatch,
        root,
        capsys,
        "migrate",
        "source",
        "api",
        "--api-url",
        "https://roadmap.example",
    )
    assert config == {"source": "api", "api_url": "https://roadmap.example"}
    assert run(monkeypatch, root, capsys, "migrate", "source", "yaml")["source"] == "yaml"
    with pytest.raises(SystemExit):
        run(monkeypatch, root, capsys, "migrate", "source", "api", "--api-url", 'x" y')


def test_migrate_sql_reads_the_snapshot_not_the_worktree(tmp_path_factory, monkeypatch, capsys):
    for key in [k for k in os.environ if k.startswith("GIT_")]:
        monkeypatch.delenv(key)
    root = git_repo(
        tmp_path_factory.mktemp("repo"), [{"id": "T-1", "title": "固定した題", "status": "todo"}]
    )
    work = tmp_path_factory.mktemp("work")
    run(monkeypatch, root, capsys, "migrate", "snapshot", str(work / "snap"))
    # 固定の後に作業ツリーを変えても、SQL は固定したものから作る
    demo = root / "initiatives/demo.yaml"
    demo.write_text(demo.read_text().replace("固定した題", "後で変えた題"))
    run(monkeypatch, root, capsys, "migrate", "sql", str(work / "snap"), str(work / "a.sql"))
    sql = (work / "a.sql").read_text()
    assert "固定した題".encode().hex().upper() in sql.upper()
    assert "後で変えた題".encode().hex().upper() not in sql.upper()

    # checkout のスキーマだけを変えても、比較は固定したスキーマで検証する
    schema = root / "schema/roadmap.schema.json"
    schema.write_text(schema.read_text().replace('"minLength": 1', '"minLength": 100'))
    result = run(
        monkeypatch, root, capsys, "migrate", "compare", str(work / "snap"), str(work / "snap")
    )
    assert result == {"same": True}

    # 固定したものを書き換えたら、SQL も比較も作らない
    frozen = work / "snap/initiatives/demo.yaml"
    frozen.write_text(frozen.read_text().replace("固定した題", "書き換えた題"))
    with pytest.raises(SystemExit, match="中身が変わっています"):
        run(monkeypatch, root, capsys, "migrate", "sql", str(work / "snap"), str(work / "b.sql"))
    with pytest.raises(SystemExit, match="中身が変わっています"):
        run(monkeypatch, root, capsys, "migrate", "compare", str(work / "snap"), str(work / "snap"))
    assert not (work / "b.sql").exists()


def test_migrate_counts_covers_every_data_table():
    from roadmap import admin

    folder = Path(__file__).parents[1] / "migrations/data"
    sql = "".join(p.read_text() for p in folder.glob("*.sql"))
    assert set(admin.COUNTED) == set(re.findall(r"^CREATE TABLE (\w+)", sql, re.MULTILINE))


def test_migrate_counts_reports_rows_without_contents(tmp_path, monkeypatch, capsys):
    from roadmap import admin

    root = make_repo(tmp_path, [])
    seen = {}

    def fake_run(command, **kwargs):
        seen["command"] = command
        rows = [{t: 1 if t == "tasks" else 0 for t in admin.COUNTED}]
        return subprocess.CompletedProcess(command, 0, json.dumps([{"results": rows}]), "")

    monkeypatch.setattr(admin.subprocess, "run", fake_run)
    result = run(monkeypatch, root, capsys, "migrate", "counts", "--remote")
    assert result["empty"] is False and result["counts"]["tasks"] == 1
    assert "--remote" in seen["command"] and "COUNT(*)" in seen["command"][-1]

    def broken(command, **kwargs):
        return subprocess.CompletedProcess(command, 1, "", "secret detail")

    monkeypatch.setattr(admin.subprocess, "run", broken)
    with pytest.raises(SystemExit) as e:
        run(monkeypatch, root, capsys, "migrate", "counts")
    assert "secret detail" not in str(e.value)

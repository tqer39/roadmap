"""HTTP API と既存 CLI のデータ形式の境界。秘密はキーチェーンだけから読む。"""

from __future__ import annotations

import json
import subprocess
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import UUID, uuid4

from .store import INITIATIVE_KEYS, TASK_KEYS, Doc, Roadmap


def legacy(data: dict, keys: list[str]) -> dict:
    return {k: v for k, v in data.items() if k in keys and v not in (None, [], "")}


class UncertainResponse(SystemExit):
    """応答を失い、書き込みの成否を確かめられない。"""


class ApiError(SystemExit):
    """サーバーが理由を付けて断り、書き込まれていないことが確かな失敗。"""

    status: int
    error: str


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # 別のホストに Bearer を渡さず、POST の GET への変更も防ぐ。
        return None


def keychain_token(url: str) -> str:
    try:
        result = subprocess.run(
            ["security", "find-generic-password", "-s", "roadmap", "-a", url, "-w"],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        raise SystemExit("キーチェーンから個人用トークンを読めません") from e
    token = result.stdout.strip()
    if result.returncode or not token or any(c.isspace() for c in token):
        raise SystemExit(
            "キーチェーンに個人用トークンを登録してください（service: roadmap、account: API の URL）"
        )
    return token


def api_origin(url: str) -> str:
    """CLI と登録タスクで同じ URL の検証とアカウント名を使う。"""
    if not isinstance(url, str):
        raise SystemExit("api_url を指定してください")
    try:
        parsed = urlsplit(url)
        _ = parsed.port
    except ValueError as e:
        raise SystemExit("api_url は正しいオリジンを指定してください") from e
    if (
        any(c.isspace() for c in url)
        or parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or "?" in url
        or "#" in url
        or parsed.path not in ("", "/")
        or (parsed.scheme == "http" and parsed.hostname not in ("localhost", "127.0.0.1", "::1"))
    ):
        raise SystemExit("api_url は HTTPS のオリジン（手元は localhost の HTTP）にしてください")
    return url.rstrip("/")


class Client:
    # 同期からの書き込みの目印。Linear が正本の欄は、これが無いとサーバーが断る（worker/index.ts）。
    sync = False

    def __init__(self, config: dict):
        self.url = api_origin(config.get("api_url", ""))
        parsed = urlsplit(self.url)
        self.token = keychain_token(self.url)
        handlers = [NoRedirect()]
        if parsed.scheme == "http":
            # localhost の平文トークンが環境変数のプロキシへ渡るのを防ぐ。
            handlers.append(ProxyHandler({}))
        self.opener = build_opener(*handlers)

    def request(self, path: str, body: dict | None = None, *, shape: bool = True):
        """shape は取り組み・タスクの形の確かめ。保守のモードなど、ほかの形の応答では False にする。"""
        payload = None if body is None else json.dumps(body).encode()
        req = Request(
            self.url + path,
            data=payload,
            headers={
                "User-Agent": "roadmap-cli",
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
                **({"Roadmap-Sync": "1"} if self.sync else {}),
            },
        )
        # 応答だけ失った POST も、同じ本文（op_id）で 1 回だけ送り直す。
        for attempt in range(2):
            try:
                with self.opener.open(req, timeout=15) as response:
                    data = json.load(response)
                    if not shape:
                        if not isinstance(data, dict):
                            raise ValueError("応答の形が違います")
                        return data
                    many = path in (
                        "/api/initiatives",
                        "/api/tasks?all=true",
                        "/api/next",
                        "/api/milestones",
                    )
                    # 取り組みの id にも「milestone」は入りうるので、道の全体か操作名で見分ける。
                    milestone = path == "/api/milestones" or path.endswith("_milestone")
                    keys = ("initiative", "name", "date") if milestone else ("title", "status")
                    if not isinstance(data, list if many else dict):
                        raise ValueError("応答の形が違います")
                    for item in data if many else [data]:
                        if not isinstance(item, dict) or not all(
                            isinstance(item.get(key), str) for key in ("id", *keys)
                        ):
                            raise ValueError("応答の欄が足りません")
                        if milestone and not isinstance(item.get("version"), int):
                            raise ValueError("マイルストーンの版がありません")
                        if item["id"].startswith("T-") and (
                            not isinstance(item.get("version"), int)
                            or not isinstance(item.get("initiative"), str)
                        ):
                            raise ValueError("タスクの版と取り組みがありません")
                    return data
            except HTTPError as e:
                non_json = False
                try:
                    detail = json.load(e)
                except ValueError:
                    non_json = True
                    detail = {}
                except (OSError, HTTPException):
                    detail = {}
                error = detail.get("error") if isinstance(detail, dict) else None
                # 5xx は適用後にゲートウェイが返すこともある。Hub が明示した
                # 保守・書き込み失敗以外は、元の操作 ID で成否を確かめる。
                # 設定エラーは Hub の再送照合より前なので、前の要求の未適用を保証しない。
                confirmed = isinstance(error, str) and (
                    (400 <= e.code < 500 and e.code != 408)
                    or (e.code == 503 and error in ("maintenance", "write_failed"))
                )
                message = detail.get("message") if isinstance(detail, dict) else None
                if not isinstance(message, str):
                    message = "設定・権限とサーバーの状態を確認してください"
                    if non_json and 400 <= e.code < 500:
                        message = "JSON でない応答です。アプリの手前の入口が返した可能性があります。接続先と入口の設定を確認してください"
                if isinstance(detail, dict) and detail.get("error") == "version_conflict":
                    message += "。読み直してから実行してください"
                failure = (ApiError if confirmed else UncertainResponse)(
                    f"API エラー（HTTP {e.code}）: {message.replace(self.token, '[秘匿]')}"
                )
                if isinstance(failure, ApiError):
                    failure.status, failure.error = e.code, error
                raise failure from e
            except (OSError, HTTPException) as e:
                if attempt:
                    raise UncertainResponse(
                        "API と通信できません。操作の成否を確認してください"
                    ) from e
            except (ValueError, UnicodeError) as e:
                raise UncertainResponse("API の JSON 応答を読めません") from e

    def write(self, op: str, args: dict, op_id: str | None = None):
        try:
            operation_id = str(UUID(op_id)) if op_id is not None else str(uuid4())
        except ValueError as e:
            raise SystemExit("--op-id は UUID を指定してください") from e
        try:
            return self.request(f"/api/ops/{op}", {"op_id": operation_id, "args": args})
        except UncertainResponse as e:
            retry = f"--op-id {operation_id}"
            if "version" in args:
                retry += f" --expected-version {args['version']}"
            raise SystemExit(
                f"{e}\n書き込みの成否を確認し、送り直す場合は同じ引数に {retry} を付けてください"
            ) from e

    def next_tasks(self) -> list[dict]:
        rows = []
        for task in self.request("/api/next"):
            unmet = task["unmet"]
            waiting = bool(task.get("blocked_reason") or unmet)
            rows.append(
                {
                    **legacy(task, TASK_KEYS),
                    "initiative": task["initiative"],
                    "stuck": task["status"] not in ("done", "canceled") and waiting,
                    "ready": task["status"] == "todo" and not waiting,
                    "unmet_depends_on": unmet,
                }
            )
        return rows

    def milestones(self) -> list[dict]:
        return [
            {k: m[k] for k in ("id", "initiative", "name", "date", "version")}
            for m in self.request("/api/milestones")
        ]

    def milestone_version(self, mid: str) -> int:
        for m in self.milestones():
            if m["id"] == mid:
                return m["version"]
        raise SystemExit(f"マイルストーン {mid} がありません")

    def initiative_version(self, slug: str) -> int:
        version = self.request(f"/api/initiatives/{quote(slug, safe='')}").get("version")
        if not isinstance(version, int):
            raise SystemExit("取り組みの版を読めません。Worker を更新してください")
        return version

    def load(self, root) -> Roadmap:
        rm = Roadmap(root, source="api")

        def add_initiative(item):
            data = legacy(item, INITIATIVE_KEYS)
            data.setdefault("summary", "")
            data["tasks"] = []
            slug = data["id"]
            rm.initiatives[slug] = Doc(root / "initiatives" / f"{slug}.yaml", data, "initiative")

        for item in self.request("/api/initiatives"):
            add_initiative(item)
        for task in self.request("/api/tasks?all=true"):
            if task["initiative"] not in rm.initiatives:
                # 一覧を取る間に追加された取り組みにも追いつく。
                add_initiative(
                    self.request(f"/api/initiatives/{quote(task['initiative'], safe='')}")
                )
            rm.initiatives[task["initiative"]].data["tasks"].append(legacy(task, TASK_KEYS))
        return rm

    def command(self, args):
        name = args.cmd
        if name == "archive":
            return []  # D1 は閉じたタスクも同じ表に保持する。
        values = vars(args)
        if (
            values.get("expected_version") is not None
            and name != "edit-initiative"
            and not values.get("id", "").startswith(("T-", "M-"))
        ):
            raise SystemExit("取り組みへのリンクの追加に --expected-version は使えません")
        fields = {
            "add": (
                "add_task",
                [
                    "initiative",
                    "title",
                    "status",
                    "depends_on",
                    "parent",
                    "blocked_reason",
                    "environment",
                    "phase",
                    "start",
                    "due",
                    "estimate",
                    "notes",
                ],
            ),
            "add-initiative": ("add_initiative", ["title", "summary", "environment", "target"]),
            "edit-initiative": ("edit_initiative", ["title", "summary"]),
            "status": ("set_status", ["status"]),
            "block": ("block", ["reason"]),
            "unblock": ("unblock", []),
            "depend": ("depend", ["deps", "remove"]),
            "parent": ("set_parent", ["parent"]),
            "phase": ("set_phase", ["phase"]),
            "schedule": ("schedule", ["start", "due", "estimate", "clear"]),
            "link": ("link", ["urls"]),
            "add-milestone": ("add_milestone", ["initiative", "name", "date"]),
            "edit-milestone": ("edit_milestone", ["initiative", "name", "date"]),
            "remove-milestone": ("remove_milestone", []),
        }
        op, keys = fields[name]
        params = {k: values[k] for k in keys if values.get(k) is not None}
        if name == "add":
            params["links"] = args.link or []
        elif name == "add-initiative":
            params["id"] = args.slug
        elif name in ("edit-initiative", "edit-milestone", "remove-milestone"):
            read = self.initiative_version if name == "edit-initiative" else self.milestone_version
            params["id"] = args.id
            params["version"] = (
                args.expected_version if args.expected_version is not None else read(args.id)
            )
        elif name != "add-milestone":
            params["id"] = args.id
            if args.id.startswith("T-"):
                if values.get("expected_version") is not None:
                    params["version"] = args.expected_version
                else:
                    task = self.request(f"/api/tasks/{quote(args.id, safe='')}")
                    params["version"] = task["version"]
        result = self.write(op, params, values.get("op_id"))
        if name.endswith("-milestone"):
            return {k: result[k] for k in ("id", "initiative", "name", "date", "version")}
        if name == "link":
            return {"id": result["id"], "links": result["links"]}
        if name == "edit-initiative":
            return {k: result[k] for k in ("id", "title", "summary")}
        if name == "add-initiative":
            return {
                **legacy(result, INITIATIVE_KEYS),
                "summary": result.get("summary", ""),
                "tasks": [],
            }
        return legacy(result, TASK_KEYS)

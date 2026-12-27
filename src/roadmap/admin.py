"""移行（設計書 5.3）と保守のモード（4.2）の CLI。どれも本番の作業手順から 1 つずつ呼ぶ。

実データの中身は表示しない（件数と一致・不一致だけ）。出力先はリポジトリの外に限る（8.1）。
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import subprocess
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote

from . import migrate
from .migrate import MigrationError
from .store import configuration

DATA_DIRS = ("initiatives", "archive", "notes")
# 固定するもの。schema は検証に要る（固定したものだけで SQL を作り、比べるため）。
FROZEN_DIRS = (*DATA_DIRS, "schema")
MANIFEST = "snapshot.json"


def _git(root: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, check=False)


def fixed_state(root: Path) -> dict:
    """取り込み元のコミットと 3 つのディレクトリの木のハッシュ（5.3 の手順 3・6）。未コミットの変更があれば失敗。"""
    status = _git(root, "status", "--porcelain", "--untracked-files=all", "--", *DATA_DIRS)
    if status.returncode:
        raise MigrationError("git の状態を読めません")
    if status.stdout.strip():
        raise MigrationError("initiatives・archive・notes に未コミットの変更があります")
    head = _git(root, "rev-parse", "HEAD").stdout.strip()
    trees = {}
    for d in DATA_DIRS:
        r = _git(root, "rev-parse", "--verify", "--quiet", f"HEAD:{d}")
        trees[d] = r.stdout.strip() if r.returncode == 0 else None
    return {"commit": head, "trees": trees}


def _digest(snap: Path) -> str:
    """固定したファイルの中身のハッシュ。固定した後に書き換えられていないかを見る。"""
    h = hashlib.sha256()
    for d in FROZEN_DIRS:
        for path in sorted(p for p in (snap / d).rglob("*") if p.is_file()):
            rel = path.relative_to(snap).as_posix().encode()
            h.update(len(rel).to_bytes(8, "big") + rel)
            body = path.read_bytes()
            h.update(len(body).to_bytes(8, "big") + body)
    return h.hexdigest()


def checked_snapshot(snap: Path) -> dict:
    """固定の記録を読み、固定したファイルが書き換えられていないことを確かめる。"""
    try:
        recorded = json.loads((snap / MANIFEST).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise MigrationError("固定の記録を読めません") from e
    if not isinstance(recorded, dict) or recorded.get("digest") != _digest(snap):
        raise MigrationError("固定した後に中身が変わっています")
    return recorded


def snapshot(root: Path, output: Path) -> dict:
    """HEAD のコミットから 3 つのディレクトリと schema をリポジトリの外へ固定し、コミット・木・中身のハッシュを控える。

    作業ツリーではなくコミットから取り出す。以後の SQL と比較は、この固定したものだけを読む。
    """
    output = migrate._outside(output, root)
    if output.exists():
        raise MigrationError("固定先は存在しないディレクトリにしてください")
    state = fixed_state(root)
    present = [d for d, tree in state["trees"].items() if tree]
    output.mkdir(mode=0o700, parents=True)
    archive = subprocess.run(
        ["git", "archive", "--format=tar", state["commit"], *present, "schema"],
        cwd=root,
        capture_output=True,
        check=False,
    )
    extract = subprocess.run(
        ["tar", "-x", "-C", str(output)], input=archive.stdout, capture_output=True, check=False
    )
    if archive.returncode or extract.returncode:
        raise MigrationError("固定に失敗しました（内容は表示しません）")
    for d in DATA_DIRS:
        (output / d).mkdir(mode=0o700, exist_ok=True)
    state = {**state, "digest": _digest(output)}
    migrate._write(output / MANIFEST, json.dumps(state, indent=2) + "\n")
    return state


def verify_snapshot(root: Path, output: Path) -> dict:
    """手順 6: 作業ツリーに差分がなく、HEAD と木のハッシュが固定したときと同じこと。"""
    recorded = checked_snapshot(output)
    now = fixed_state(root)
    if now != {"commit": recorded.get("commit"), "trees": recorded.get("trees")}:
        raise MigrationError("固定したときから HEAD か木のハッシュが変わっています")
    return recorded


COUNTED = (*migrate.TABLES, "milestones", "events", "ops", "write_guard")


def counts(database: str, *, cwd: Path, local: bool, persist_to: Path | None) -> dict[str, int]:
    """データの D1 の表ごとの行数（中身は読まない）。取り込みの前に空であることを確かめ、記録するため。"""
    # D1 は複合 SELECT の項の数に上限があるので、UNION ではなく 1 行のスカラー副問い合わせで数える。
    query = "SELECT " + ", ".join(f"(SELECT COUNT(*) FROM {t}) AS {t}" for t in COUNTED)
    command = ["d1", "execute", database]
    command += ["--local" if local else "--remote", "--json", "--command", query]
    if persist_to is not None:
        command += ["--persist-to", str(migrate._outside(persist_to, cwd))]
    result = subprocess.run(
        migrate.wrangler_command(command, cwd=cwd, local=local),
        cwd=cwd,
        capture_output=True,
        text=True,
        env={**os.environ, "WRANGLER_WRITE_LOGS": "false", "WRANGLER_SEND_METRICS": "false"},
        check=False,
    )
    try:
        if result.returncode:
            raise ValueError
        row = json.loads(result.stdout)[0]["results"][0]
        found = {t: int(n) for t, n in row.items()}
        if set(found) != set(COUNTED):
            raise ValueError
        return found
    except (ValueError, KeyError, TypeError, IndexError):
        raise MigrationError("D1 の行数を読めませんでした（内容は表示しません）") from None


@contextmanager
def _lock(root: Path):
    # CLI の保存と同じロック。進行中の保存が終わるのを待ってから印を変える。
    with (root / ".roadmap.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def freeze(root: Path) -> None:
    """停止の印を置く。以後この checkout の CLI は書かない（ロックを取った後で印を読み直すため）。"""
    with _lock(root):
        (root / ".roadmap-freeze").touch()


def unfreeze(root: Path) -> None:
    with _lock(root):
        (root / ".roadmap-freeze").unlink(missing_ok=True)


def set_source(root: Path, source: str, api_url: str | None) -> dict:
    """roadmap.toml を書き換える（手順 7.1 と切り戻し）。ロックの中で os.replace し、読み直して確かめる。"""
    current = configuration(root) if (root / "roadmap.toml").exists() else {}
    url = api_url if api_url is not None else current.get("api_url")
    if source == "api" and not url:
        raise SystemExit("source = api には --api-url が要ります")
    body = f"source = {json.dumps(source)}\n"
    if url:
        if (
            not isinstance(url, str)
            or any(c in url for c in '"\\')
            or any(c.isspace() for c in url)
        ):
            raise SystemExit("api_url に空白や引用符を入れないでください")
        body += f"api_url = {json.dumps(url)}\n"
    path = root / "roadmap.toml"
    tmp = root / ".roadmap.toml.tmp"
    with _lock(root):
        tmp.write_text(body, encoding="utf-8")
        os.replace(tmp, path)
    return configuration(root)


def maintenance(root: Path, action: str, work_id: str | None, from_: str | None) -> dict:
    """保守のモード（/api/admin/maintenance）。roadmap.toml の api_url へ、管理者のトークンで送る。

    移行の間は source = "yaml" のままなので、向き先によらず api_url を使う。
    """
    from .api import Client

    config = configuration(root)
    if not config.get("api_url"):
        raise SystemExit("roadmap.toml に api_url を書いてください（source は yaml のままでよい）")
    client = Client(config)
    if action == "status":
        return client.request("/api/admin/maintenance", shape=False)
    if not work_id:
        raise SystemExit("--work-id を指定してください")
    body = {"work_id": work_id}
    if action == "takeover":
        if not from_:
            raise SystemExit("takeover には --from（今の作業 ID）が要ります")
        body["from"] = from_
    return client.request(f"/api/admin/maintenance/{quote(action, safe='')}", body, shape=False)


def run(root: Path, args) -> tuple[dict, str]:
    """migrate・admin のサブコマンド。（--json の値, 人向けの表示）を返す。"""
    try:
        if args.cmd == "admin":
            result = maintenance(root, args.action, args.work_id, getattr(args, "from_", None))
            return result, (
                f"mode: {result.get('mode')}  owner: {result.get('owner')}  queued: {result.get('queued')}  "
                f"inflight: {result.get('inflight')}  last_event_id: {result.get('last_event_id')}"
            )
        action = args.action
        if action == "snapshot":
            state = snapshot(root, Path(args.output))
            return state, f"固定しました: {state['commit']}"
        if action == "verify-snapshot":
            state = verify_snapshot(root, Path(args.output))
            return state, f"固定したときと同じです: {state['commit']}"
        if action == "sql":
            # 作業ツリーではなく、固定したものから作る（固定の後の変更を本番に入れない）。
            snap = Path(args.snapshot)
            checked_snapshot(snap)
            migrate.generate_sql(snap, migrate._outside(Path(args.output), root))
            return {"output": str(Path(args.output).resolve())}, f"SQL を作りました: {args.output}"
        if action == "export":
            tables = migrate.read_d1(
                args.database,
                cwd=root,
                local=not args.remote,
                persist_to=Path(args.persist_to) if args.persist_to else None,
            )
            migrate.export_yaml(tables, Path(args.output), repository=root)
            rows = {name: len(r) for name, r in tables.items()}
            return {"output": str(Path(args.output).resolve()), "counts": rows}, (
                f"書き出しました: {args.output}（取り組み {rows['initiatives']} 件、タスク {rows['tasks']} 件）"
            )
        if action == "counts":
            found = counts(
                args.database,
                cwd=root,
                local=not args.remote,
                persist_to=Path(args.persist_to) if args.persist_to else None,
            )
            empty = not any(found.values())
            return {"counts": found, "empty": empty}, (
                "空です"
                if empty
                else "空ではありません: " + ", ".join(f"{t} {n}" for t, n in found.items() if n)
            )
        if action == "compare":
            checked_snapshot(Path(args.snapshot))
            same = migrate.compare_yaml(
                # 両側とも固定して照合したスナップショットのスキーマで検証する（checkout のスキーマは見ない）
                Path(args.snapshot),
                Path(args.exported),
            )
            if not same:
                raise MigrationError("一致しません（内容は表示しません）")
            return {"same": True}, "一致しました"
        if action == "freeze":
            freeze(root)
            return {"frozen": True}, "停止の印を置きました"
        if action == "unfreeze":
            unfreeze(root)
            return {"frozen": False}, "停止の印を消しました"
        if action == "source":
            config = set_source(root, args.source, args.api_url)
            return config, f"roadmap.toml: source = {config['source']}"
    except MigrationError as e:
        raise SystemExit(f"エラー: {e}") from None
    raise SystemExit(f"エラー: 知らない操作です: {action}")


def add_parsers(sub, common) -> None:
    # --json は末端のコマンドにだけ付ける（親にも付けると、子の既定値で上書きされる）。
    mp = sub.add_parser("migrate", help="YAML と D1 の移行（設計書 5.3）")
    msub = mp.add_subparsers(dest="action", required=True)
    sp = msub.add_parser(
        "snapshot",
        help="HEAD の initiatives・archive・notes をリポジトリの外へ固定",
        parents=[common],
    )
    sp.add_argument("output")
    sp = msub.add_parser(
        "verify-snapshot", help="固定したときと HEAD・木のハッシュが同じか", parents=[common]
    )
    sp.add_argument("output")
    sp = msub.add_parser(
        "sql", help="固定した YAML から、空の D1 へ流す SQL を作る", parents=[common]
    )
    sp.add_argument("snapshot")
    sp.add_argument("output")
    sp = msub.add_parser(
        "counts", help="データの D1 の表ごとの行数（中身は出さない）", parents=[common]
    )
    sp.add_argument(
        "--database", default="DB", help="wrangler の D1 のバインディング名（既定: DB）"
    )
    sp.add_argument("--remote", action="store_true", help="本番の D1 を読む（既定は手元）")
    sp.add_argument("--persist-to", help="手元の D1 の置き場所（wrangler の --persist-to）")
    sp = msub.add_parser("export", help="D1 を今と同じ形の YAML に書き出す", parents=[common])
    sp.add_argument("output")
    sp.add_argument(
        "--database", default="DB", help="wrangler の D1 のバインディング名（既定: DB）"
    )
    sp.add_argument("--remote", action="store_true", help="本番の D1 を読む（既定は手元）")
    sp.add_argument("--persist-to", help="手元の D1 の置き場所（wrangler の --persist-to）")
    sp = msub.add_parser(
        "compare", help="固定したものと書き出しを正規化して比べる", parents=[common]
    )
    sp.add_argument("snapshot")
    sp.add_argument("exported")
    msub.add_parser("freeze", help="この checkout に停止の印を置く", parents=[common])
    msub.add_parser("unfreeze", help="この checkout の停止の印を消す", parents=[common])
    sp = msub.add_parser("source", help="roadmap.toml の向き先を書き換える", parents=[common])
    sp.add_argument("source", choices=["yaml", "api"])
    sp.add_argument("--api-url")

    ap = sub.add_parser("admin", help="管理者の操作")
    asub = ap.add_subparsers(dest="area", required=True)
    mt = asub.add_parser("maintenance", help="保守のモード（設計書 4.2）", parents=[common])
    mt.add_argument("action", choices=["status", "close", "open", "release", "takeover"])
    mt.add_argument("--work-id")
    mt.add_argument("--from", dest="from_", metavar="WORK_ID", help="takeover の前の作業 ID")

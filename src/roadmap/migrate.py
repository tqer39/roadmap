"""YAML と D1 の移行。実データや DB のエラー本文はログに出さない。"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml

from roadmap.store import CLOSED, Doc, Roadmap, validate

TABLES = {
    "initiatives": "id title summary status environment target legacy",
    "initiative_links": "initiative_id position url",
    "tasks": "id initiative_id title status blocked_reason environment phase start_date due_date estimate completed parent_id duplicate_of handoff legacy notes_body",
    "task_deps": "task_id depends_on",
    "task_links": "task_id position url",
    "task_relations": "task_id related_id",
    "notes": "task_id body",
}
TASK_COLUMNS = {
    "start": "start_date",
    "due": "due_date",
    "parent": "parent_id",
}
TASK_FIELDS = "id title status blocked_reason environment phase start due estimate completed parent duplicate_of handoff legacy".split()


class MigrationError(ValueError):
    """値を含めない、移行の失敗。"""


def _load(root: Path) -> Roadmap:
    rm = Roadmap.load(root)
    if validate(rm):
        raise MigrationError("移行元の検証に失敗しました（内容は表示しません）")
    return rm


def _validate_with_schema(rm: Roadmap, schema_root: Path) -> bool:
    # 検証のスキーマだけを借り、移行元に残る notes/ を D1 のデータへ混ぜて検査しない。
    original = rm.root
    with tempfile.TemporaryDirectory(prefix="roadmap-schema-") as directory:
        rm.root = Path(directory)
        try:
            (rm.root / "schema").mkdir()
            shutil.copyfile(
                schema_root / "schema/roadmap.schema.json", rm.root / "schema/roadmap.schema.json"
            )
            return not validate(rm)
        finally:
            rm.root = original


def _outside(path: Path, repository: Path) -> Path:
    path = path.resolve()
    if path.is_relative_to(repository.resolve()):
        raise MigrationError("出力先はリポジトリの外にしてください")
    return path


def _write(path: Path, body: str) -> None:
    # 既存ファイルを上書きせず、共有の一時ディレクトリでも本人だけが読めるようにする。
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
        f.write(body)


def _sql(value) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, (dict, list)):
        value = json.dumps(value, ensure_ascii=False)
    if isinstance(value, int):
        return str(value)
    # NUL を含む本文も SQL の文字列リテラルを壊さずに保つ。
    return "CAST(X'" + str(value).encode("utf-8").hex() + "' AS TEXT)"


def generate_sql(root: Path, output: Path) -> None:
    """検証済み YAML を、空のデータ D1 用の SQL にする（表は適用済み）。"""
    output = _outside(output, root)
    rm = _load(root)
    lines = []
    # 一部だけ入った DB や履歴のある DB へ混ぜない。失敗時も値は表示しない。
    tables = [*TABLES, "events", "ops", "write_guard"]
    condition = " AND ".join(f"NOT EXISTS (SELECT 1 FROM {t})" for t in tables)
    lines += [f"INSERT INTO write_guard (ok) SELECT CASE WHEN {condition} THEN 1 ELSE NULL END;"]

    def insert(table, row):
        row = {
            k: json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v
            for k, v in row.items()
        }
        chunks = {}
        for key, value in row.items():
            if (
                key
                in {"notes_body", "body", "title", "summary", "legacy", "handoff", "blocked_reason"}
                and isinstance(value, str)
                and len(value) > 1024
            ):
                chunks[key] = [value[i : i + 1024] for i in range(0, len(value), 1024)]
        initial = {k: chunks[k][0] if k in chunks else v for k, v in row.items()}
        lines.append(
            f"INSERT INTO {table} ({', '.join(initial)}) VALUES ({', '.join(_sql(v) for v in initial.values())});"
        )
        for key, pieces in chunks.items():
            primary = "task_id" if table == "notes" else "id"
            for piece in pieces[1:]:
                lines.append(
                    f"UPDATE {table} SET {key} = {key} || {_sql(piece)} WHERE {primary} = {_sql(row[primary])};"
                )

    for doc in rm.initiatives.values():
        data = doc.data
        insert("initiatives", {k: data.get(k) for k in TABLES["initiatives"].split()})
        for pos, url in enumerate(data.get("links", [])):
            insert("initiative_links", {"initiative_id": doc.slug, "position": pos, "url": url})
    for doc in rm.docs():
        for task in doc.tasks():
            row = {TASK_COLUMNS.get(k, k): task.get(k) for k in TASK_FIELDS}
            # 取り込みのトランザクション境界に依存せず、後ろのタスクも参照できるようにする。
            row.update(parent_id=None, duplicate_of=None)
            row["initiative_id"] = doc.slug
            note = rm.notes_path(task["id"])
            row["notes_body"] = note.read_bytes().decode("utf-8") if note.exists() else None
            insert("tasks", row)
    for doc in rm.docs():
        for task in doc.tasks():
            tid = task["id"]
            references = {
                TASK_COLUMNS.get(key, key): task[key]
                for key in ("parent", "duplicate_of")
                if task.get(key) is not None
            }
            if references:
                assignments = ", ".join(
                    f"{key} = {_sql(value)}" for key, value in references.items()
                )
                lines.append(f"UPDATE tasks SET {assignments} WHERE id = {_sql(tid)};")
            for target in task.get("depends_on", []):
                insert("task_deps", {"task_id": tid, "depends_on": target})
            for target in task.get("related", []):
                insert("task_relations", {"task_id": tid, "related_id": target})
            for pos, url in enumerate(task.get("links", [])):
                insert("task_links", {"task_id": tid, "position": pos, "url": url})
            if "notes" in task:
                insert("notes", {"task_id": tid, "body": task["notes"]})
    lines.append("DELETE FROM write_guard;")
    if any(len(line.encode("utf-8")) > 100_000 for line in lines):
        raise MigrationError("SQL が D1 の文の長さの上限を超えます（内容は表示しません）")
    _write(output, "\n".join(lines) + "\n")


def wrangler_command(arguments: list[str], *, cwd: Path, local: bool) -> list[str]:
    """remote だけ共通のキーチェーン経路を通し、手元の検証は認証なしで保つ。"""
    command = ["pnpm", "exec", "wrangler", *arguments]
    if not local:
        command = [
            sys.executable,
            str((cwd / "scripts/secrets-sync").resolve()),
            "--exec",
            "--stage",
            "cloudflare",
            *command,
        ]
    return command


def read_d1(
    database: str, *, cwd: Path, local: bool = True, persist_to: Path | None = None
) -> dict[str, list[dict]]:
    """保守モードで書き込みを止めた D1 から、全表を行ごとに読む。"""
    parts = [f"SELECT {', '.join(fields.split())} FROM {table}" for table, fields in TABLES.items()]
    command = [
        "d1",
        "execute",
        database,
        "--local" if local else "--remote",
        "--json",
        "--command",
        "; ".join(parts),
    ]
    if persist_to is not None:
        command += ["--persist-to", str(_outside(persist_to, cwd))]
    result = subprocess.run(
        wrangler_command(command, cwd=cwd, local=local),
        cwd=cwd,
        capture_output=True,
        text=True,
        env={**os.environ, "WRANGLER_WRITE_LOGS": "false", "WRANGLER_SEND_METRICS": "false"},
    )
    if result.returncode:
        raise MigrationError("D1 の読み出しに失敗しました（内容は表示しません）")
    try:
        response = json.loads(result.stdout)
        if len(response) != len(TABLES) or not all(r["success"] for r in response):
            raise ValueError
        tables = {name: result["results"] for name, result in zip(TABLES, response, strict=True)}
        if any(
            not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows)
            for rows in tables.values()
        ):
            raise ValueError
        return tables
    except (ValueError, KeyError, TypeError, IndexError):
        raise MigrationError("D1 の応答が不正です（内容は表示しません）") from None


def export_yaml(tables: dict[str, list[dict]], output: Path, *, repository: Path) -> None:
    """D1 の表を YAML と Markdown に戻す。既存ディレクトリへの上書きはしない。"""
    output = _outside(output, repository)
    if output.exists():
        raise MigrationError("書き出し先は存在しないディレクトリにしてください")
    initiatives = {}
    for row in tables["initiatives"]:
        data = {k: v for k, v in row.items() if v is not None}
        if "legacy" in data:
            data["legacy"] = json.loads(data["legacy"])
        data.setdefault("summary", "")
        data["tasks"] = []
        initiatives[data["id"]] = data
    tasks, bodies = {}, {}
    for row in tables["tasks"]:
        task = {
            k: row[TASK_COLUMNS.get(k, k)]
            for k in TASK_FIELDS
            if row.get(TASK_COLUMNS.get(k, k)) is not None
        }
        for field in ("handoff", "legacy"):
            if field in task:
                task[field] = json.loads(task[field])
        tasks[task["id"]] = task
        if row.get("notes_body") is not None:
            bodies[task["id"]] = row["notes_body"]
    for table, owner, key, value in [
        ("initiative_links", "initiative_id", "links", "url"),
        ("task_links", "task_id", "links", "url"),
        ("task_deps", "task_id", "depends_on", "depends_on"),
        ("task_relations", "task_id", "related", "related_id"),
    ]:
        for row in sorted(tables[table], key=lambda r: r.get("position", 0)):
            target = initiatives if table == "initiative_links" else tasks
            target[row[owner]].setdefault(key, []).append(row[value])
    for row in tables["notes"]:
        tasks[row["task_id"]]["notes"] = row["body"]
    rm = Roadmap(repository)
    for slug, data in initiatives.items():
        rm.initiatives[slug] = Doc(output / "initiatives" / f"{slug}.yaml", data, "initiative")
    for row in tables["tasks"]:
        task = tasks[row["id"]]
        slug = row["initiative_id"]
        if task["status"] in CLOSED:
            if slug not in rm.archives:
                rm.archives[slug] = Doc(
                    output / "archive" / f"{slug}.yaml",
                    {"initiative": slug, "tasks": []},
                    "archive",
                )
            rm.archives[slug].data["tasks"].append(task)
        else:
            rm.initiatives[slug].data["tasks"].append(task)
    if not _validate_with_schema(rm, repository):
        raise MigrationError("書き出すデータの検証に失敗しました（内容は表示しません）")
    # 値由来のファイル名は validate の後にだけ使う。
    output.mkdir(mode=0o700, parents=True)
    for folder in ("initiatives", "archive", "notes"):
        (output / folder).mkdir(mode=0o700)
    for doc in rm.docs():
        _write(doc.path, yaml.safe_dump(doc.data, allow_unicode=True, sort_keys=False))
    for tid, body in bodies.items():
        _write(output / "notes" / f"{tid}.md", body)


def normalized(root: Path, *, schema_root: Path | None = None) -> dict:
    """配置と集合の順序を除き、全項目と Markdown 本文を比較できる形にする。"""
    rm = Roadmap.load(root)
    if not _validate_with_schema(rm, schema_root or root):
        raise MigrationError("比較対象の検証に失敗しました（内容は表示しません）")
    initiatives, tasks = {}, {}
    for slug, doc in rm.initiatives.items():
        initiatives[slug] = {
            k: v for k, v in doc.data.items() if k != "tasks" and v not in (None, [], "")
        }
    for doc in rm.docs():
        for original in doc.tasks():
            task = {k: v for k, v in original.items() if v not in (None, [], "")}
            for key in ("depends_on", "related"):
                if key in task:
                    task[key] = sorted(task[key])
            tasks[task["id"]] = {"initiative": doc.slug, **task}
    bodies = {p.stem: p.read_bytes().decode("utf-8") for p in (root / "notes").glob("*.md")}
    if set(bodies) - set(tasks):
        raise MigrationError("対応するタスクのない本文があります（内容は表示しません）")
    return {"initiatives": initiatives, "tasks": tasks, "notes": bodies}


def compare_yaml(snapshot: Path, exported: Path, *, schema_root: Path | None = None) -> bool:
    """不一致の値を表示せず、固定したコピーと書き出しを比較する。"""
    return normalized(snapshot, schema_root=schema_root) == normalized(
        exported, schema_root=schema_root or snapshot
    )

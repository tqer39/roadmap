import json
import os
import runpy
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from roadmap.admin import MANIFEST, _digest
from roadmap.migrate import TABLES, MigrationError, compare_yaml, export_yaml, generate_sql

REPOSITORY = Path(__file__).resolve().parents[1]


def source(tmp_path):
    root = tmp_path / "repo"
    for folder in ("initiatives", "archive", "notes", "schema"):
        (root / folder).mkdir(parents=True)
    shutil.copy(REPOSITORY / "schema/roadmap.schema.json", root / "schema")
    (root / "roadmap.toml").write_text('source = "yaml"\n')
    task = {
        "id": "T-2",
        "title": "種をまく ' ; 日本語",
        "status": "todo",
        "depends_on": ["T-1"],
        "related": ["T-1"],
        "duplicate_of": "T-1",
        "parent": "T-3",
        "notes": "短いメモ\n次の行",
        "environment": "Mac Studio",
        "phase": "実装",
        "start": "2026-12-01",
        "due": "2026-12-03",
        "estimate": 3,
        "blocked_reason": "返事待ち",
        "links": ["https://example.com/2", "https://example.com/1"],
        "handoff": {
            "context": "理由",
            "next_step": "次",
            "assignee": "agent",
            "workspace": {
                "repo": "https://example.com/repo",
                "branch": "demo",
                "path": "/tmp/demo",
            },
        },
        "legacy": {"linear": "DEMO-2", "linear_labels": ["x", "y"]},
    }
    data = {
        "id": "garden",
        "title": "庭",
        "summary": "",
        "status": "active",
        "environment": "Mac Studio",
        "target": "2026-12-31",
        "links": ["https://example.com/garden"],
        "legacy": {"linear_project": "庭"},
        "tasks": [task, {"id": "T-3", "title": "親", "status": "todo"}],
    }
    (root / "initiatives/garden.yaml").write_text(yaml.safe_dump(data, allow_unicode=True))
    (root / "archive/garden.yaml").write_text(
        yaml.safe_dump(
            {
                "initiative": "garden",
                "tasks": [
                    {"id": "T-1", "title": "準備", "status": "done", "completed": "2026-12-01"}
                ],
            }
        )
    )
    (root / "notes/T-2.md").write_bytes("# 長い本文\r\n'日本語'\x00\r\n".encode())
    (root / "notes/T-1.md").write_bytes(b"")
    return root


def database():
    db = sqlite3.connect(":memory:", isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    for path in sorted((REPOSITORY / "migrations/data").glob("*.sql")):
        db.executescript(path.read_text())
    return db


def tables(db):
    return {
        name: [dict(row) for row in db.execute(f"SELECT {', '.join(fields.split())} FROM {name}")]
        for name, fields in TABLES.items()
    }


def test_round_trip_all_fields_and_bodies(tmp_path):
    root = source(tmp_path)
    sql = tmp_path / "import.sql"
    generate_sql(root, sql)
    db = database()
    execute_autocommit(db, sql)
    exported = tmp_path / "exported"
    export_yaml(tables(db), exported, repository=root)
    assert compare_yaml(root, exported)
    assert sql.stat().st_mode & 0o777 == 0o600
    assert exported.stat().st_mode & 0o777 == 0o700
    (exported / "notes/T-2.md").write_text("違う本文")
    assert not compare_yaml(root, exported)


def test_local_d1_round_trip(tmp_path):
    from roadmap.migrate import read_d1

    root = source(tmp_path)
    # 各 SQL 文は 100 KB 未満、本文全体は単一値への集約の上限 2 MB を超える。
    for tid in ("T-1", "T-2", "T-3"):
        (root / "notes" / f"{tid}.md").write_text("架空の本文\n" * 40_000)
    sql = tmp_path / "import.sql"
    generate_sql(root, sql)
    assert max(len(line.encode()) for line in sql.read_text().splitlines()) < 100_000
    state = tmp_path / "state"
    env = {**os.environ, "WRANGLER_WRITE_LOGS": "false", "WRANGLER_SEND_METRICS": "false"}
    for path in [*sorted((REPOSITORY / "migrations/data").glob("*.sql")), sql]:
        result = subprocess.run(
            [
                "pnpm",
                "exec",
                "wrangler",
                "d1",
                "execute",
                "DB",
                "--local",
                "--persist-to",
                str(state),
                "--file",
                str(path),
            ],
            cwd=REPOSITORY,
            env=env,
            capture_output=True,
        )
        assert result.returncode == 0, "架空データのローカル D1 への取り込みに失敗"
    exported = tmp_path / "d1-export"
    export_yaml(read_d1("DB", cwd=REPOSITORY, persist_to=state), exported, repository=root)
    assert compare_yaml(root, exported)


def execute_autocommit(db, sql):
    for statement in sql.read_text().splitlines():
        assert db.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert db.execute("PRAGMA defer_foreign_keys").fetchone()[0] == 0
        db.execute(statement)
        assert not db.in_transaction
    assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert db.execute("SELECT count(*) FROM write_guard").fetchone()[0] == 0


def test_round_trip_forward_cross_initiative_references(tmp_path):
    root = source(tmp_path)
    path = root / "initiatives/garden.yaml"
    data = yaml.safe_load(path.read_text())
    parent = data["tasks"].pop()
    data["tasks"][0]["duplicate_of"] = "T-3"
    path.write_text(yaml.safe_dump(data, allow_unicode=True))
    (root / "initiatives/zoo.yaml").write_text(
        yaml.safe_dump(
            {"id": "zoo", "title": "動物園", "summary": "", "status": "active", "tasks": [parent]},
            allow_unicode=True,
        )
    )
    sql = tmp_path / "import.sql"
    generate_sql(root, sql)
    assert "PRAGMA" not in sql.read_text()
    db = database()
    execute_autocommit(db, sql)
    assert [row[0] for row in db.execute("SELECT id FROM tasks ORDER BY rowid")] == [
        "T-2",
        "T-3",
        "T-1",
    ]
    exported = tmp_path / "exported"
    export_yaml(tables(db), exported, repository=root)
    assert compare_yaml(root, exported)


@pytest.mark.parametrize(
    "invalid",
    [
        None,
        "PRAGMA defer_foreign_keys = ON;",
        "private-invalid-sql;",
        "missing-update",
        "foreign-key",
        "snapshot",
    ],
)
def test_check_sql_command(tmp_path, invalid):
    root = source(tmp_path)
    (root / MANIFEST).write_text(json.dumps({"digest": _digest(root)}))
    sql = tmp_path / "import.sql"
    generate_sql(root, sql)
    if invalid == "missing-update":
        sql.write_text(
            "\n".join(
                line
                for line in sql.read_text().splitlines()
                if not line.startswith("UPDATE tasks SET parent_id")
            )
            + "\n"
        )
    elif invalid == "foreign-key":
        lines = sql.read_text().splitlines()
        index = next(i for i, line in enumerate(lines) if line.startswith("INSERT INTO tasks"))
        prefix, values = lines[index].split(" VALUES (")
        columns = prefix.split("(", 1)[1].removesuffix(")").split(", ")
        values = values.removesuffix(");").split(", ")
        values[columns.index("parent_id")] = "'T-3'"
        lines[index] = prefix + " VALUES (" + ", ".join(values) + ");"
        sql.write_text("\n".join(lines) + "\n")
    elif invalid == "snapshot":
        (root / "notes/T-2.md").write_text("固定後に変えた架空の本文")
    elif invalid:
        with sql.open("a") as stream:
            stream.write(invalid + "\n")
    result = subprocess.run(
        ["uv", "run", "--locked", "python", "scripts/check_migration_sql.py", str(root), str(sql)],
        cwd=REPOSITORY,
        capture_output=True,
        text=True,
    )
    assert result.returncode == (1 if invalid else 0)
    if invalid:
        assert "内容は表示しません" in result.stderr
        assert invalid not in result.stderr + result.stdout


@pytest.mark.parametrize("fail_export", [False, True])
def test_check_sql_keeps_private_export_beside_sql(tmp_path, monkeypatch, fail_export):
    root = source(tmp_path)
    (root / MANIFEST).write_text(json.dumps({"digest": _digest(root)}))
    sql = tmp_path / "import.sql"
    generate_sql(root, sql)
    namespace = runpy.run_path(str(REPOSITORY / "scripts/check_migration_sql.py"))
    created = []

    def inspect_export(data, output, *, repository):
        directory = output.parent
        created.append(directory)
        assert directory.parent == sql.parent.resolve()
        assert directory.stat().st_mode & 0o777 == 0o700
        assert not directory.is_relative_to(REPOSITORY)
        export_yaml(data, output, repository=repository)
        if fail_export:
            raise ValueError

    monkeypatch.setitem(namespace["main"].__globals__, "export_yaml", inspect_export)
    monkeypatch.setattr(sys, "argv", ["check-sql", str(root), str(sql)])
    if fail_export:
        with pytest.raises(SystemExit) as exc:
            namespace["main"]()
        assert exc.value.code == 1
    else:
        namespace["main"]()
    assert len(created) == 1
    assert not created[0].exists()


def test_check_sql_rejects_repository_work_directory(tmp_path, monkeypatch):
    root = source(tmp_path)
    (root / MANIFEST).write_text(json.dumps({"digest": _digest(root)}))
    sql = tmp_path / "import.sql"
    generate_sql(root, sql)
    sql.rename(root / "import.sql")
    shutil.copytree(REPOSITORY / "migrations", root / "migrations")
    namespace = runpy.run_path(str(REPOSITORY / "scripts/check_migration_sql.py"))
    monkeypatch.setitem(
        namespace["main"].__globals__, "__file__", str(root / "scripts/check_migration_sql.py")
    )

    def reject_creation(*args, **kwargs):
        pytest.fail("リポジトリ内で一時ディレクトリを作ろうとした")

    monkeypatch.setattr("tempfile.TemporaryDirectory", reject_creation)
    monkeypatch.setattr(sys, "argv", ["check-sql", str(root), str(root / "import.sql")])
    with pytest.raises(SystemExit) as exc:
        namespace["main"]()
    assert exc.value.code == 1
    assert not list(root.glob("roadmap-sql-check-*"))


@pytest.mark.parametrize("occupied", [*TABLES, "events", "ops", "write_guard"])
def test_import_rejects_nonempty_database(tmp_path, occupied):
    root = source(tmp_path)
    sql = tmp_path / "import.sql"
    generate_sql(root, sql)
    db = database()
    execute_autocommit(db, sql)
    # 各表だけが残る場合も、最初の文で止める。
    db.execute("PRAGMA foreign_keys = OFF")
    for table in [*TABLES, "events", "ops", "write_guard"]:
        if table != occupied:
            db.execute(f"DELETE FROM {table}")
    if occupied == "events":
        db.execute("INSERT INTO events (actor, op_id, op) VALUES ('test', 'test', 'test')")
    elif occupied == "ops":
        db.execute("INSERT INTO ops (op_id, status) VALUES ('test', 'done')")
    elif occupied == "write_guard":
        db.execute("INSERT INTO write_guard (ok) VALUES (1)")
    db.execute("PRAGMA foreign_keys = ON")
    before = list(db.iterdump())
    first = sql.read_text().splitlines()[0]
    assert first.startswith("INSERT INTO write_guard")
    with pytest.raises(sqlite3.IntegrityError):
        db.execute(first)
    assert list(db.iterdump()) == before


def test_export_uses_schema_without_reading_repository_notes(tmp_path):
    root = source(tmp_path)
    sql = tmp_path / "import.sql"
    generate_sql(root, sql)
    db = database()
    db.executescript("BEGIN;\n" + sql.read_text() + "COMMIT;")
    # 切り戻す D1 では、元の YAML とタスクの集合が違うこともある。
    (root / "notes/T-999.md").write_text("移行元だけに残る架空の本文")
    exported = tmp_path / "exported"
    export_yaml(tables(db), exported, repository=root)
    assert not (exported / "notes/T-999.md").exists()
    assert (exported / "notes/T-2.md").exists()


def test_output_cannot_be_in_repository_or_overwrite(tmp_path):
    root = source(tmp_path)
    with pytest.raises(MigrationError, match="リポジトリの外"):
        generate_sql(root, root / "export.sql")
    link = tmp_path / "link"
    link.symlink_to(root, target_is_directory=True)
    with pytest.raises(MigrationError):
        generate_sql(root, link / "export.sql")
    output = tmp_path / "output.sql"
    output.write_text("残す")
    with pytest.raises(FileExistsError):
        generate_sql(root, output)
    assert output.read_text() == "残す"


def test_invalid_source_does_not_leak_values_or_write(tmp_path):
    root = source(tmp_path)
    path = root / "initiatives/garden.yaml"
    data = yaml.safe_load(path.read_text())
    data["tasks"][0]["status"] = "private-invalid-value"
    path.write_text(yaml.safe_dump(data))
    output = tmp_path / "output.sql"
    with pytest.raises(MigrationError) as exc:
        generate_sql(root, output)
    assert "private-invalid-value" not in str(exc.value)
    assert not output.exists()


def test_read_d1_captures_errors(monkeypatch, tmp_path):
    from subprocess import CompletedProcess

    from roadmap.migrate import read_d1

    monkeypatch.setattr(
        "roadmap.migrate.subprocess.run",
        lambda *a, **k: CompletedProcess([], 1, "private", "private"),
    )
    with pytest.raises(MigrationError, match="読み出し") as exc:
        read_d1("DB", cwd=tmp_path)
    assert "private" not in str(exc.value)
    result = [{"success": True, "results": []} for name in TABLES]
    monkeypatch.setattr(
        "roadmap.migrate.subprocess.run",
        lambda *a, **k: CompletedProcess([], 0, json.dumps(result), ""),
    )
    assert read_d1("DB", cwd=tmp_path) == {name: [] for name in TABLES}

"""架空のサンプルをメモリ内の SQLite に入れ、YAML のスキーマでも検証する。"""

import sqlite3
import tempfile
from pathlib import Path

from roadmap.migrate import TABLES, export_yaml


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    with sqlite3.connect(":memory:") as db, tempfile.TemporaryDirectory() as temporary:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        for migration in sorted((root / "migrations/data").glob("*.sql")):
            db.executescript(migration.read_text())
        db.executescript((root / "sample/seed.sql").read_text())
        tables = {
            name: [
                dict(row) for row in db.execute(f"SELECT {', '.join(fields.split())} FROM {name}")
            ]
            for name, fields in TABLES.items()
        }
        export_yaml(tables, Path(temporary) / "sample", repository=root)
    print("サンプルデータの検証に成功しました。")


if __name__ == "__main__":
    main()

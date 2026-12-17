"""生成した移行 SQL を、外部キーの遅延なしで 1 文ずつ検査する。"""

import argparse
import sqlite3
import tempfile
from pathlib import Path

from roadmap.admin import checked_snapshot
from roadmap.migrate import TABLES, _outside, compare_yaml, export_yaml


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("sql", type=Path)
    args = parser.parse_args()
    repository = Path(__file__).resolve().parents[1]
    try:
        sql_path = _outside(args.sql, repository)
        checked_snapshot(args.snapshot)
        with sqlite3.connect(":memory:", isolation_level=None) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys = ON")
            for path in sorted((repository / "migrations/data").glob("*.sql")):
                db.executescript(path.read_text())
            # generate_sql は、文字列を hex にして 1 行に 1 文を書き出す。
            for statement in sql_path.read_text().splitlines():
                if (
                    db.execute("PRAGMA foreign_keys").fetchone()[0] != 1
                    or db.execute("PRAGMA defer_foreign_keys").fetchone()[0] != 0
                    or db.in_transaction
                ):
                    raise ValueError
                db.execute(statement)
            if (
                db.in_transaction
                or db.execute("PRAGMA foreign_keys").fetchone()[0] != 1
                or db.execute("PRAGMA defer_foreign_keys").fetchone()[0] != 0
                or db.execute("PRAGMA foreign_key_check").fetchall()
                or db.execute("SELECT count(*) FROM write_guard").fetchone()[0]
            ):
                raise ValueError
            tables = {
                name: [
                    dict(row)
                    for row in db.execute(f"SELECT {fields.replace(' ', ', ')} FROM {name}")
                ]
                for name, fields in TABLES.items()
            }
            # 強制終了で残っても、SQL と同じ作業用ディレクトリの削除で片付くようにする。
            with tempfile.TemporaryDirectory(
                prefix="roadmap-sql-check-", dir=sql_path.parent
            ) as directory:
                exported = Path(directory) / "export"
                export_yaml(tables, exported, repository=args.snapshot)
                if not compare_yaml(args.snapshot, exported):
                    raise ValueError
    except (OSError, ValueError, sqlite3.Error):
        # SQL や本文を含む例外を表示しない。
        parser.exit(1, "移行 SQL の検査に失敗しました（内容は表示しません）\n")
    print("外部キー有効・遅延なし・1 文ずつの取り込みと書き戻しが一致しました")


if __name__ == "__main__":
    main()
